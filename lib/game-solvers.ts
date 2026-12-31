/**
 * Programmatic puzzle solvers for the Android app control path.
 * Gemini extracts the board once as strict JSON; these bots solve and emit
 * the full action batch (no LLM reasoning on moves).
 */

export type SolverAction = {
  type: string;
  x?: number;
  y?: number;
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  ms?: number;
  element?: number;
  dir?: "up" | "down" | "left" | "right";
};

/** Pixel-eye GRID line from app v10. */
export type GridSpec = {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  rows: number;
  cols: number;
};

export type ScreenElement = {
  index: number;
  className: string;
  labels: string[];
  id: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  flags: string[];
};

export type PuzzleKind = "sudoku" | "tictactoe" | "2048" | "sliding";

export type PadTarget = [number, number] | number;

export type SudokuExtract = {
  game: "sudoku";
  grid_bounds: [number, number, number, number];
  cells: number[][];
  pad: Record<string, PadTarget>;
};

export type TicTacToeExtract = {
  game: "tictactoe";
  grid_bounds: [number, number, number, number];
  cells: number[][];
  /** 1 = X to move, 2 = O to move */
  turn: 1 | 2;
};

export type Game2048Extract = {
  game: "2048";
  board: number[][];
  /** Center of the board for swipe gestures (0..1000). */
  center?: [number, number];
  grid_bounds?: [number, number, number, number];
};

export type SlidingExtract = {
  game: "sliding";
  size: 3 | 4;
  grid_bounds: [number, number, number, number];
  cells: number[][];
};

export type PuzzleExtract = SudokuExtract | TicTacToeExtract | Game2048Extract | SlidingExtract;

export type SolverResult = {
  thought: string;
  expect: string;
  done: boolean;
  answer: string;
  actions: SolverAction[];
  batch_gap_ms?: number;
  game: PuzzleKind;
};

function clamp1000(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1000, Math.round(value)));
}

function inRange1000(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 1000;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  return null;
}

function stripFences(text: string): string {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) return fenced[1].trim();
  const embedded = trimmed.match(/\{[\s\S]*\}/);
  return embedded ? embedded[0] : trimmed;
}

function parseBounds(value: unknown): [number, number, number, number] | null {
  if (!Array.isArray(value) || value.length < 4) return null;
  const nums = value.slice(0, 4).map((n) => Number(n));
  if (!nums.every(inRange1000)) return null;
  const x1 = clamp1000(Math.min(nums[0], nums[2]));
  const y1 = clamp1000(Math.min(nums[1], nums[3]));
  const x2 = clamp1000(Math.max(nums[0], nums[2]));
  const y2 = clamp1000(Math.max(nums[1], nums[3]));
  if (x2 - x1 < 40 || y2 - y1 < 40) return null;
  return [x1, y1, x2, y2];
}

function parseGrid(value: unknown, size: number): number[][] | null {
  if (!Array.isArray(value) || value.length !== size) return null;
  const out: number[][] = [];
  for (const row of value) {
    if (!Array.isArray(row) || row.length !== size) return null;
    const parsed = row.map((cell) => {
      const n = Number(cell);
      return Number.isFinite(n) ? Math.round(n) : NaN;
    });
    if (parsed.some((n) => !Number.isFinite(n))) return null;
    out.push(parsed);
  }
  return out;
}

function cellCenter(
  bounds: [number, number, number, number],
  row: number,
  col: number,
  size: number,
): { x: number; y: number } {
  const [x1, y1, x2, y2] = bounds;
  const w = (x2 - x1) / size;
  const h = (y2 - y1) / size;
  return {
    x: clamp1000(x1 + (col + 0.5) * w),
    y: clamp1000(y1 + (row + 0.5) * h),
  };
}

function padAction(pad: Record<string, PadTarget>, digit: number): SolverAction | null {
  const key = String(digit);
  const target = pad[key] ?? pad[digit as unknown as string];
  if (typeof target === "number" && target >= 1) return { type: "tap", element: Math.round(target) };
  if (Array.isArray(target) && target.length >= 2) {
    const x = Number(target[0]);
    const y = Number(target[1]);
    if (inRange1000(x) && inRange1000(y)) return { type: "tap", x: clamp1000(x), y: clamp1000(y) };
  }
  return null;
}

/** Detect puzzle kind from package/title/goal text. */
export function detectPuzzleKind(text: string): PuzzleKind | null {
  const t = text.toLowerCase();
  if (/sudoku|سودوكو|سودوكو|سُودوكو/.test(t)) return "sudoku";
  if (/tic[\s-]?tac[\s-]?toe|\bx\s*o\b|إكس\s*أو|اكس\s*او|تكتك/.test(t)) return "tictactoe";
  if (/\b2048\b/.test(t)) return "2048";
  if (/15[\s-]?puzzle|8[\s-]?puzzle|sliding\s*puzzle|لوحة\s*الانزلاق|لغز\s*الانزلاق|لعبة\s*المنزلقة/.test(t)) {
    return "sliding";
  }
  return null;
}

export function parsePuzzleExtract(text: string): PuzzleExtract | null {
  try {
    const parsed = JSON.parse(stripFences(text)) as Record<string, unknown>;
    const gameRaw = String(parsed.game || parsed.type || "")
      .trim()
      .toLowerCase();
    const game =
      gameRaw === "sudoku"
        ? "sudoku"
        : gameRaw === "tictactoe" || gameRaw === "tic-tac-toe" || gameRaw === "ttt"
          ? "tictactoe"
          : gameRaw === "2048"
            ? "2048"
            : gameRaw === "sliding" || gameRaw === "15" || gameRaw === "8" || gameRaw === "15-puzzle"
              ? "sliding"
              : null;
    if (!game) return null;

    if (game === "sudoku") {
      const bounds = parseBounds(parsed.grid_bounds);
      const cells = parseGrid(parsed.cells, 9);
      const padRec = asRecord(parsed.pad);
      if (!bounds || !cells || !padRec) return null;
      for (const row of cells) {
        for (const n of row) {
          if (n < 0 || n > 9) return null;
        }
      }
      const pad: Record<string, PadTarget> = {};
      for (let d = 1; d <= 9; d++) {
        const raw = padRec[String(d)] ?? padRec[d];
        if (typeof raw === "number" && raw >= 1) {
          pad[String(d)] = Math.round(raw);
        } else if (Array.isArray(raw) && raw.length >= 2) {
          const x = Number(raw[0]);
          const y = Number(raw[1]);
          if (!inRange1000(x) || !inRange1000(y)) return null;
          pad[String(d)] = [clamp1000(x), clamp1000(y)];
        } else {
          return null;
        }
      }
      return { game: "sudoku", grid_bounds: bounds, cells, pad };
    }

    if (game === "tictactoe") {
      const bounds = parseBounds(parsed.grid_bounds);
      const cells = parseGrid(parsed.cells, 3);
      if (!bounds || !cells) return null;
      for (const row of cells) {
        for (const n of row) {
          if (n !== 0 && n !== 1 && n !== 2) return null;
        }
      }
      const turnRaw = Number(parsed.turn ?? 1);
      const turn: 1 | 2 = turnRaw === 2 ? 2 : 1;
      return { game: "tictactoe", grid_bounds: bounds, cells, turn };
    }

    if (game === "2048") {
      const board = parseGrid(parsed.board ?? parsed.cells, 4);
      if (!board) return null;
      for (const row of board) {
        for (const n of row) {
          if (n < 0 || (n > 0 && (n & (n - 1)) !== 0)) return null;
        }
      }
      let center: [number, number] | undefined;
      if (Array.isArray(parsed.center) && parsed.center.length >= 2) {
        const x = Number(parsed.center[0]);
        const y = Number(parsed.center[1]);
        if (inRange1000(x) && inRange1000(y)) center = [clamp1000(x), clamp1000(y)];
      }
      const bounds = parseBounds(parsed.grid_bounds) || undefined;
      if (!center && bounds) {
        center = [clamp1000((bounds[0] + bounds[2]) / 2), clamp1000((bounds[1] + bounds[3]) / 2)];
      }
      return { game: "2048", board, center, grid_bounds: bounds };
    }

    // sliding
    const sizeRaw = Number(parsed.size ?? (Array.isArray(parsed.cells) ? (parsed.cells as unknown[]).length : 0));
    const size: 3 | 4 | null = sizeRaw === 3 || sizeRaw === 4 ? sizeRaw : null;
    if (!size) return null;
    const bounds = parseBounds(parsed.grid_bounds);
    const cells = parseGrid(parsed.cells, size);
    if (!bounds || !cells) return null;
    const max = size * size - 1;
    const seen = new Set<number>();
    for (const row of cells) {
      for (const n of row) {
        if (n < 0 || n > max || seen.has(n)) return null;
        seen.add(n);
      }
    }
    if (seen.size !== size * size) return null;
    return { game: "sliding", size, grid_bounds: bounds, cells };
  } catch {
    return null;
  }
}

/** Extraction JSON schema shown to Gemini (and documented for smoke). */
export const PUZZLE_EXTRACT_SCHEMA = {
  sudoku: {
    game: "sudoku",
    grid_bounds: [0, 0, 1000, 1000],
    cells: "9x9 digits, 0=empty",
    pad: { "1": [0, 0], "9": [0, 0] },
  },
  tictactoe: {
    game: "tictactoe",
    grid_bounds: [0, 0, 1000, 1000],
    cells: "3x3 with 0 empty, 1=X, 2=O",
    turn: 1,
  },
  "2048": {
    game: "2048",
    board: "4x4 powers of 2 (0 empty)",
    center: [500, 500],
  },
  sliding: {
    game: "sliding",
    size: 3,
    grid_bounds: [0, 0, 1000, 1000],
    cells: "NxN with 0=blank",
  },
} as const;

export const PUZZLE_EXTRACT_SYSTEM =
  "You extract a puzzle board from an Android screenshot for a programmatic solver. " +
  "Reply with ONE JSON object only, no markdown, no actions. " +
  "Coordinates are integers 0..1000 of the screenshot. " +
  "Schemas: " +
  'sudoku={"game":"sudoku","grid_bounds":[x1,y1,x2,y2],"cells":[[d,...]x9],"pad":{"1":[x,y]|elementIndex,...,"9":...}} ' +
  "(cells digit 0=empty; pad maps each digit 1..9 to number-pad tap target). " +
  'tictactoe={"game":"tictactoe","grid_bounds":[x1,y1,x2,y2],"cells":[[0|1|2]x3],"turn":1|2}. ' +
  '2048={"game":"2048","board":[[n]x4],"center":[x,y]}. ' +
  'sliding={"game":"sliding","size":3|4,"grid_bounds":[x1,y1,x2,y2],"cells":[[n]xN]} (0=blank). ' +
  "Read digits carefully. If this is not a recognized puzzle, reply {\"game\":\"none\"}.";

// ---- Sudoku ----

function sudokuUnitOk(nums: number[]): boolean {
  const seen = new Set<number>();
  for (const n of nums) {
    if (n === 0) continue;
    if (n < 1 || n > 9 || seen.has(n)) return false;
    seen.add(n);
  }
  return true;
}

/** True when givens have no row/col/box conflicts. */
export function validateSudokuGivens(cells: number[][]): boolean {
  if (!cells || cells.length !== 9) return false;
  for (let r = 0; r < 9; r++) {
    if (!cells[r] || cells[r].length !== 9) return false;
    if (!sudokuUnitOk(cells[r])) return false;
  }
  for (let c = 0; c < 9; c++) {
    const col = cells.map((row) => row[c]);
    if (!sudokuUnitOk(col)) return false;
  }
  for (let br = 0; br < 9; br += 3) {
    for (let bc = 0; bc < 9; bc += 3) {
      const box: number[] = [];
      for (let r = br; r < br + 3; r++) {
        for (let c = bc; c < bc + 3; c++) box.push(cells[r][c]);
      }
      if (!sudokuUnitOk(box)) return false;
    }
  }
  return true;
}

function sudokuCandidates(grid: number[][], r: number, c: number): number[] {
  const used = new Set<number>();
  for (let i = 0; i < 9; i++) {
    used.add(grid[r][i]);
    used.add(grid[i][c]);
  }
  const br = Math.floor(r / 3) * 3;
  const bc = Math.floor(c / 3) * 3;
  for (let rr = br; rr < br + 3; rr++) {
    for (let cc = bc; cc < bc + 3; cc++) used.add(grid[rr][cc]);
  }
  const out: number[] = [];
  for (let d = 1; d <= 9; d++) if (!used.has(d)) out.push(d);
  return out;
}

function findBestEmpty(grid: number[][]): { r: number; c: number; cands: number[] } | null {
  let best: { r: number; c: number; cands: number[] } | null = null;
  for (let r = 0; r < 9; r++) {
    for (let c = 0; c < 9; c++) {
      if (grid[r][c] !== 0) continue;
      const cands = sudokuCandidates(grid, r, c);
      if (cands.length === 0) return { r, c, cands };
      if (!best || cands.length < best.cands.length) best = { r, c, cands };
      if (best.cands.length === 1) return best;
    }
  }
  return best;
}

/** Fast constraint-propagation + backtracking sudoku solver. Returns solved grid or null. */
export function solveSudoku(cells: number[][]): number[][] | null {
  if (!validateSudokuGivens(cells)) return null;
  const grid = cells.map((row) => row.slice());

  function dfs(): boolean {
    const empty = findBestEmpty(grid);
    if (!empty) return true;
    if (empty.cands.length === 0) return false;
    for (const d of empty.cands) {
      grid[empty.r][empty.c] = d;
      if (dfs()) return true;
      grid[empty.r][empty.c] = 0;
    }
    return false;
  }

  return dfs() ? grid : null;
}

/** Prefer app GRID bounds over Gemini's guessed grid_bounds. */
export function applyGridBounds<T extends { grid_bounds: [number, number, number, number] }>(
  extract: T,
  grid: GridSpec | null,
): T {
  if (!grid) return extract;
  return {
    ...extract,
    grid_bounds: [grid.x1, grid.y1, grid.x2, grid.y2],
  };
}

/** Parse `cell r,c` labels (1-based) → element index. */
export function cellElementIndex(elements: ScreenElement[], row1: number, col1: number): number | null {
  for (const el of elements) {
    for (const label of el.labels) {
      const m = label.match(/^cell\s+(\d+)\s*,\s*(\d+)$/i);
      if (!m) continue;
      if (Number(m[1]) === row1 && Number(m[2]) === col1) return el.index;
    }
  }
  return null;
}

/**
 * Build pad map from Visual elements labelled 1..9 (prefer element indices).
 * Falls back to extract.pad entries when a digit is missing.
 */
export function mergePadFromVisuals(
  pad: Record<string, PadTarget>,
  elements: ScreenElement[],
  grid: GridSpec | null,
): Record<string, PadTarget> {
  const out: Record<string, PadTarget> = { ...pad };
  const belowGrid = (el: ScreenElement) => !grid || el.y1 >= grid.y2 - 5;
  const isVisual = (el: ScreenElement) =>
    /visual/i.test(el.className) || el.flags.includes("visual") || /visual/i.test(el.id);

  for (let d = 1; d <= 9; d++) {
    const key = String(d);
    const visual = elements.find(
      (el) => isVisual(el) && belowGrid(el) && el.labels.some((label) => label.trim() === key),
    );
    if (visual) {
      out[key] = visual.index;
      continue;
    }
    const any = elements.find(
      (el) => belowGrid(el) && el.labels.some((label) => label.trim() === key),
    );
    if (any) out[key] = any.index;
  }
  return out;
}

export function sudokuFillActions(
  extract: SudokuExtract,
  solution: number[][],
  maxActions = 80,
  elements: ScreenElement[] = [],
): SolverAction[] {
  const actions: SolverAction[] = [];
  const size = 9;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (extract.cells[r][c] !== 0) continue;
      const digit = solution[r][c];
      if (digit < 1 || digit > 9) continue;
      const pad = padAction(extract.pad, digit);
      if (!pad) continue;
      const cellEl = cellElementIndex(elements, r + 1, c + 1);
      if (actions.length + 2 > maxActions) return actions;
      if (cellEl != null) {
        actions.push({ type: "tap", element: cellEl });
      } else {
        const center = cellCenter(extract.grid_bounds, r, c, size);
        actions.push({ type: "tap", x: center.x, y: center.y });
      }
      actions.push(pad);
    }
  }
  return actions;
}

/** True when givens are conflict-free and the board has at least one solution. */
export function sudokuExtractIsValid(cells: number[][]): boolean {
  if (!validateSudokuGivens(cells)) return false;
  return solveSudoku(cells) != null;
}

export function buildSudokuSolverResult(
  extract: SudokuExtract,
  elements: ScreenElement[] = [],
  grid: GridSpec | null = null,
): SolverResult | null {
  let ready = applyGridBounds(extract, grid && grid.rows === 9 && grid.cols === 9 ? grid : null);
  ready = {
    ...ready,
    pad: mergePadFromVisuals(ready.pad, elements, grid),
  };
  if (!sudokuExtractIsValid(ready.cells)) return null;
  const solution = solveSudoku(ready.cells);
  if (!solution) return null;
  const actions = sudokuFillActions(ready, solution, 80, elements);
  if (actions.length === 0) {
    return {
      game: "sudoku",
      thought: "solver:sudoku board already complete",
      expect: "puzzle solved",
      done: true,
      answer: "",
      actions: [],
    };
  }
  return {
    game: "sudoku",
    thought: grid ? "solver:sudoku programmatic fill (GRID)" : "solver:sudoku programmatic fill",
    expect: "all empty cells filled correctly",
    done: false,
    answer: "",
    actions,
    batch_gap_ms: 70,
  };
}

/** Zoom the GRID region so the next step can re-extract from a crop. */
export function zoomGridAction(grid: GridSpec): SolverAction {
  return {
    type: "zoom",
    x1: grid.x1,
    y1: grid.y1,
    x2: grid.x2,
    y2: grid.y2,
  };
}

// ---- Tic-tac-toe (minimax) ----

function tttWinner(board: number[][]): 0 | 1 | 2 {
  const lines = [
    [board[0][0], board[0][1], board[0][2]],
    [board[1][0], board[1][1], board[1][2]],
    [board[2][0], board[2][1], board[2][2]],
    [board[0][0], board[1][0], board[2][0]],
    [board[0][1], board[1][1], board[2][1]],
    [board[0][2], board[1][2], board[2][2]],
    [board[0][0], board[1][1], board[2][2]],
    [board[0][2], board[1][1], board[2][0]],
  ];
  for (const line of lines) {
    if (line[0] && line[0] === line[1] && line[1] === line[2]) return line[0] as 1 | 2;
  }
  return 0;
}

function tttMinimax(board: number[][], turn: 1 | 2, me: 1 | 2): { score: number; r: number; c: number } {
  const win = tttWinner(board);
  if (win === me) return { score: 10, r: -1, c: -1 };
  if (win && win !== me) return { score: -10, r: -1, c: -1 };
  const empties: Array<[number, number]> = [];
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) if (board[r][c] === 0) empties.push([r, c]);
  if (empties.length === 0) return { score: 0, r: -1, c: -1 };

  let best = { score: turn === me ? -Infinity : Infinity, r: empties[0][0], c: empties[0][1] };
  for (const [r, c] of empties) {
    board[r][c] = turn;
    const next: 1 | 2 = turn === 1 ? 2 : 1;
    const result = tttMinimax(board, next, me);
    board[r][c] = 0;
    if (turn === me) {
      if (result.score > best.score) best = { score: result.score, r, c };
    } else if (result.score < best.score) {
      best = { score: result.score, r, c };
    }
  }
  return best;
}

export function bestTicTacToeMove(cells: number[][], turn: 1 | 2): { r: number; c: number } | null {
  if (tttWinner(cells)) return null;
  const copy = cells.map((row) => row.slice());
  const move = tttMinimax(copy, turn, turn);
  if (move.r < 0) return null;
  return { r: move.r, c: move.c };
}

export function buildTicTacToeSolverResult(
  extract: TicTacToeExtract,
  elements: ScreenElement[] = [],
  grid: GridSpec | null = null,
): SolverResult | null {
  const ready = applyGridBounds(extract, grid && grid.rows === 3 && grid.cols === 3 ? grid : null);
  const move = bestTicTacToeMove(ready.cells, ready.turn);
  if (!move) return null;
  const cellEl = cellElementIndex(elements, move.r + 1, move.c + 1);
  const action: SolverAction =
    cellEl != null
      ? { type: "tap", element: cellEl }
      : (() => {
          const center = cellCenter(ready.grid_bounds, move.r, move.c, 3);
          return { type: "tap", x: center.x, y: center.y };
        })();
  return {
    game: "tictactoe",
    thought: "solver:tictactoe minimax",
    expect: "my mark placed",
    done: false,
    answer: "",
    actions: [action],
  };
}

// ---- 2048 (shallow expectimax → 1–3 swipes) ----

type Dir = "up" | "down" | "left" | "right";

function slideLine(line: number[], reverse: boolean): { line: number[]; moved: boolean } {
  const vals = reverse ? line.slice().reverse() : line.slice();
  const filtered = vals.filter((n) => n > 0);
  const merged: number[] = [];
  let moved = filtered.length !== vals.filter((n) => n > 0).length;
  for (let i = 0; i < filtered.length; i++) {
    if (i + 1 < filtered.length && filtered[i] === filtered[i + 1]) {
      merged.push(filtered[i] * 2);
      i += 1;
      moved = true;
    } else {
      merged.push(filtered[i]);
    }
  }
  while (merged.length < 4) merged.push(0);
  if (!moved) {
    for (let i = 0; i < 4; i++) if (merged[i] !== vals[i]) moved = true;
  }
  const out = reverse ? merged.reverse() : merged;
  for (let i = 0; i < 4; i++) if (out[i] !== line[i]) moved = true;
  return { line: out, moved };
}

function move2048(board: number[][], dir: Dir): { board: number[][]; moved: boolean } {
  const next = board.map((row) => row.slice());
  let moved = false;
  if (dir === "left" || dir === "right") {
    for (let r = 0; r < 4; r++) {
      const result = slideLine(next[r], dir === "right");
      next[r] = result.line;
      if (result.moved) moved = true;
    }
  } else {
    for (let c = 0; c < 4; c++) {
      const col = [next[0][c], next[1][c], next[2][c], next[3][c]];
      const result = slideLine(col, dir === "down");
      for (let r = 0; r < 4; r++) next[r][c] = result.line[r];
      if (result.moved) moved = true;
    }
  }
  return { board: next, moved };
}

function score2048(board: number[][]): number {
  let empty = 0;
  let mono = 0;
  let max = 0;
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      const v = board[r][c];
      if (v === 0) empty += 1;
      if (v > max) max = v;
      if (c < 3 && board[r][c] && board[r][c + 1] && board[r][c] >= board[r][c + 1]) mono += 1;
      if (r < 3 && board[r][c] && board[r + 1][c] && board[r][c] >= board[r + 1][c]) mono += 1;
    }
  }
  return empty * 12 + mono * 2 + Math.log2(max || 1);
}

export function plan2048Swipes(board: number[][], maxSwipes = 3): Dir[] {
  const dirs: Dir[] = ["up", "down", "left", "right"];
  const plan: Dir[] = [];
  let current = board.map((row) => row.slice());
  for (let step = 0; step < maxSwipes; step++) {
    let best: { dir: Dir; score: number; board: number[][] } | null = null;
    for (const dir of dirs) {
      const result = move2048(current, dir);
      if (!result.moved) continue;
      const s = score2048(result.board);
      if (!best || s > best.score) best = { dir, score: s, board: result.board };
    }
    if (!best) break;
    plan.push(best.dir);
    current = best.board;
  }
  return plan;
}

function swipeAction(center: [number, number], dir: Dir): SolverAction {
  const [cx, cy] = center;
  const span = 180;
  if (dir === "up") return { type: "swipe", x: cx, y: clamp1000(cy + span / 2), x2: cx, y2: clamp1000(cy - span / 2), ms: 180 };
  if (dir === "down") return { type: "swipe", x: cx, y: clamp1000(cy - span / 2), x2: cx, y2: clamp1000(cy + span / 2), ms: 180 };
  if (dir === "left") return { type: "swipe", x: clamp1000(cx + span / 2), y: cy, x2: clamp1000(cx - span / 2), y2: cy, ms: 180 };
  return { type: "swipe", x: clamp1000(cx - span / 2), y: cy, x2: clamp1000(cx + span / 2), y2: cy, ms: 180 };
}

export function build2048SolverResult(extract: Game2048Extract): SolverResult | null {
  const center: [number, number] =
    extract.center ||
    (extract.grid_bounds
      ? [
          clamp1000((extract.grid_bounds[0] + extract.grid_bounds[2]) / 2),
          clamp1000((extract.grid_bounds[1] + extract.grid_bounds[3]) / 2),
        ]
      : [500, 500]);
  const dirs = plan2048Swipes(extract.board, 3);
  if (dirs.length === 0) return null;
  return {
    game: "2048",
    thought: "solver:2048 shallow expectimax",
    expect: "tiles merged / moved",
    done: false,
    answer: "",
    actions: dirs.map((dir) => swipeAction(center, dir)),
    batch_gap_ms: 120,
  };
}

// ---- Sliding puzzle (BFS for 3x3, IDA*-style heuristic search for 4x4) ----

function slidingKey(cells: number[][]): string {
  return cells.map((row) => row.join(",")).join(";");
}

function slidingGoal(size: number): number[][] {
  const out: number[][] = [];
  let n = 1;
  for (let r = 0; r < size; r++) {
    const row: number[] = [];
    for (let c = 0; c < size; c++) {
      row.push(r === size - 1 && c === size - 1 ? 0 : n++);
    }
    out.push(row);
  }
  return out;
}

function findBlank(cells: number[][]): { r: number; c: number } {
  for (let r = 0; r < cells.length; r++) {
    for (let c = 0; c < cells[r].length; c++) {
      if (cells[r][c] === 0) return { r, c };
    }
  }
  return { r: 0, c: 0 };
}

function manhattan(cells: number[][]): number {
  const size = cells.length;
  let sum = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      const v = cells[r][c];
      if (v === 0) continue;
      const gr = Math.floor((v - 1) / size);
      const gc = (v - 1) % size;
      sum += Math.abs(gr - r) + Math.abs(gc - c);
    }
  }
  return sum;
}

function slidingNeighbors(cells: number[][]): Array<{ board: number[][]; br: number; bc: number; tr: number; tc: number }> {
  const size = cells.length;
  const blank = findBlank(cells);
  const out: Array<{ board: number[][]; br: number; bc: number; tr: number; tc: number }> = [];
  for (const [dr, dc] of [
    [-1, 0],
    [1, 0],
    [0, -1],
    [0, 1],
  ] as const) {
    const r = blank.r + dr;
    const c = blank.c + dc;
    if (r < 0 || c < 0 || r >= size || c >= size) continue;
    const next = cells.map((row) => row.slice());
    next[blank.r][blank.c] = next[r][c];
    next[r][c] = 0;
    // Tap the tile that slides into the blank (at r,c before move).
    out.push({ board: next, br: blank.r, bc: blank.c, tr: r, tc: c });
  }
  return out;
}

/** BFS for 8-puzzle; capped IDA* / greedy for 15-puzzle. Returns tile tap cells (row,col). */
export function solveSliding(cells: number[][], maxMoves = 40): Array<{ r: number; c: number }> | null {
  const size = cells.length;
  const goal = slidingGoal(size);
  const goalKey = slidingKey(goal);
  if (slidingKey(cells) === goalKey) return [];

  if (size === 3) {
    type Node = { board: number[][]; path: Array<{ r: number; c: number }> };
    const start: Node = { board: cells.map((row) => row.slice()), path: [] };
    const queue: Node[] = [start];
    const seen = new Set([slidingKey(start.board)]);
    while (queue.length > 0) {
      const node = queue.shift()!;
      if (node.path.length >= maxMoves) continue;
      for (const n of slidingNeighbors(node.board)) {
        const key = slidingKey(n.board);
        if (seen.has(key)) continue;
        const path = [...node.path, { r: n.tr, c: n.tc }];
        if (key === goalKey) return path;
        seen.add(key);
        queue.push({ board: n.board, path });
      }
    }
    return null;
  }

  // 4x4: greedy best-first with Manhattan, limited expansion.
  type Node = { board: number[][]; path: Array<{ r: number; c: number }>; h: number };
  let best: Node = {
    board: cells.map((row) => row.slice()),
    path: [],
    h: manhattan(cells),
  };
  const seen = new Set([slidingKey(best.board)]);
  const open: Node[] = [best];
  let expansions = 0;
  while (open.length > 0 && expansions < 8000) {
    open.sort((a, b) => a.h + a.path.length - (b.h + b.path.length));
    const node = open.shift()!;
    expansions += 1;
    if (slidingKey(node.board) === goalKey) return node.path;
    if (node.path.length >= maxMoves) continue;
    for (const n of slidingNeighbors(node.board)) {
      const key = slidingKey(n.board);
      if (seen.has(key)) continue;
      seen.add(key);
      const path = [...node.path, { r: n.tr, c: n.tc }];
      const h = manhattan(n.board);
      const next = { board: n.board, path, h };
      if (h < best.h) best = next;
      open.push(next);
      if (key === goalKey) return path;
    }
  }
  // Partial progress toward goal if full solve exceeds budget.
  if (best.path.length > 0) return best.path.slice(0, Math.min(maxMoves, 20));
  return null;
}

export function buildSlidingSolverResult(
  extract: SlidingExtract,
  elements: ScreenElement[] = [],
  grid: GridSpec | null = null,
): SolverResult | null {
  const ready = applyGridBounds(
    extract,
    grid && grid.rows === extract.size && grid.cols === extract.size ? grid : null,
  );
  const path = solveSliding(ready.cells, ready.size === 3 ? 40 : 20);
  if (!path || path.length === 0) {
    if (path && path.length === 0) {
      return {
        game: "sliding",
        thought: "solver:sliding already solved",
        expect: "done",
        done: true,
        answer: "",
        actions: [],
      };
    }
    return null;
  }
  const actions: SolverAction[] = [];
  for (const step of path) {
    if (actions.length >= 80) break;
    const cellEl = cellElementIndex(elements, step.r + 1, step.c + 1);
    if (cellEl != null) {
      actions.push({ type: "tap", element: cellEl });
    } else {
      const center = cellCenter(ready.grid_bounds, step.r, step.c, ready.size);
      actions.push({ type: "tap", x: center.x, y: center.y });
    }
  }
  return {
    game: "sliding",
    thought: "solver:sliding search",
    expect: "tiles closer to solved",
    done: false,
    answer: "",
    actions,
    batch_gap_ms: 80,
  };
}

export function buildSolverResult(
  extract: PuzzleExtract,
  elements: ScreenElement[] = [],
  grid: GridSpec | null = null,
): SolverResult | null {
  if (extract.game === "sudoku") return buildSudokuSolverResult(extract, elements, grid);
  if (extract.game === "tictactoe") return buildTicTacToeSolverResult(extract, elements, grid);
  if (extract.game === "2048") return build2048SolverResult(extract);
  if (extract.game === "sliding") return buildSlidingSolverResult(extract, elements, grid);
  return null;
}

/** Owner screenshot puzzle (0=empty). Must solve uniquely. */
export const OWNER_SUDOKU: number[][] = [
  [0, 0, 0, 1, 3, 0, 8, 7, 0],
  [0, 0, 9, 5, 0, 0, 0, 3, 0],
  [7, 0, 3, 0, 2, 0, 0, 0, 9],
  [0, 0, 0, 6, 9, 0, 0, 5, 1],
  [0, 2, 0, 0, 0, 0, 0, 9, 0],
  [6, 9, 0, 0, 5, 1, 0, 0, 0],
  [5, 0, 0, 0, 4, 0, 7, 0, 8],
  [0, 7, 0, 0, 0, 8, 4, 0, 0],
  [0, 4, 8, 0, 6, 5, 0, 0, 0],
];
