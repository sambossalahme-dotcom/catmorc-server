#!/usr/bin/env node
/**
 * Unit tests for programmatic puzzle solvers (no Gemini).
 */
import assert from "node:assert/strict";

const {
  solveSudoku,
  validateSudokuGivens,
  sudokuExtractIsValid,
  OWNER_SUDOKU,
  sudokuFillActions,
  buildSudokuSolverResult,
  bestTicTacToeMove,
  plan2048Swipes,
  solveSliding,
  parsePuzzleExtract,
  detectPuzzleKind,
  mergePadFromVisuals,
  cellElementIndex,
  zoomGridAction,
} = await import("../lib/game-solvers.ts");

function pass(msg) {
  console.log(`PASS ${msg}`);
}

// Owner screenshot sudoku
{
  assert.equal(validateSudokuGivens(OWNER_SUDOKU), true);
  const solution = solveSudoku(OWNER_SUDOKU);
  assert.ok(solution, "owner sudoku must solve");
  assert.equal(solution.length, 9);
  for (let r = 0; r < 9; r++) {
    for (let c = 0; c < 9; c++) {
      if (OWNER_SUDOKU[r][c] !== 0) assert.equal(solution[r][c], OWNER_SUDOKU[r][c]);
      assert.ok(solution[r][c] >= 1 && solution[r][c] <= 9);
    }
  }
  assert.equal(validateSudokuGivens(solution), true);
  // Full board: every unit complete
  for (let r = 0; r < 9; r++) {
    const set = new Set(solution[r]);
    assert.equal(set.size, 9);
  }
  const expected = [
    "452139876",
    "869574132",
    "713826549",
    "384697251",
    "125483697",
    "697251384",
    "531942768",
    "976318425",
    "248765913",
  ];
  assert.deepEqual(
    solution.map((row) => row.join("")),
    expected,
  );
  pass("owner sudoku solves to known grid");
}

// Conflict givens rejected
{
  const bad = OWNER_SUDOKU.map((row) => row.slice());
  bad[0][0] = 1; // conflicts with given 1 at [0][3]
  assert.equal(validateSudokuGivens(bad), false);
  assert.equal(solveSudoku(bad), null);
  pass("conflicting sudoku givens rejected");
}

// Fill actions: tap cell then pad; skip filled; digits match solution
{
  const pad = {};
  for (let d = 1; d <= 9; d++) pad[String(d)] = [100 + d * 80, 900];
  const extract = {
    game: "sudoku",
    grid_bounds: [50, 100, 950, 820],
    cells: OWNER_SUDOKU,
    pad,
  };
  const solution = solveSudoku(OWNER_SUDOKU);
  const actions = sudokuFillActions(extract, solution, 80);
  assert.ok(actions.length > 0 && actions.length <= 80);
  assert.equal(actions.length % 2, 0, "cell+pad pairs");
  let emptyCount = 0;
  for (const row of OWNER_SUDOKU) for (const n of row) if (n === 0) emptyCount += 1;
  assert.equal(actions.length / 2, Math.min(emptyCount, 40));
  for (let i = 0; i < actions.length; i += 2) {
    assert.equal(actions[i].type, "tap");
    assert.ok(actions[i].x >= 50 && actions[i].x <= 950);
    assert.ok(actions[i].y >= 100 && actions[i].y <= 820);
    assert.equal(actions[i + 1].type, "tap");
    const digit = Math.round((actions[i + 1].x - 100) / 80);
    assert.ok(digit >= 1 && digit <= 9);
  }
  const built = buildSudokuSolverResult(extract);
  assert.ok(built);
  assert.equal(built.done, false);
  assert.ok(built.actions.length >= 2);
  assert.match(built.thought, /solver:sudoku/);
  pass(`sudoku fill batch ${actions.length} actions`);
}

// Parse extract JSON
{
  const raw = JSON.stringify({
    game: "sudoku",
    grid_bounds: [10, 20, 900, 800],
    cells: OWNER_SUDOKU,
    pad: Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9].map((d) => [String(d), [d * 100, 920]])),
  });
  const parsed = parsePuzzleExtract(raw);
  assert.equal(parsed?.game, "sudoku");
  assert.deepEqual(parsed.grid_bounds, [10, 20, 900, 800]);
  pass("parse sudoku extract JSON");
}

// Detection
{
  assert.equal(detectPuzzleKind("goal=solve sudoku سودوكو"), "sudoku");
  assert.equal(detectPuzzleKind("play tic-tac-toe"), "tictactoe");
  assert.equal(detectPuzzleKind("2048 high score"), "2048");
  assert.equal(detectPuzzleKind("15-puzzle sliding"), "sliding");
  assert.equal(detectPuzzleKind("youtube music"), null);
  pass("puzzle kind detection");
}

// Tic-tac-toe: take winning move
{
  const board = [
    [1, 1, 0],
    [2, 2, 0],
    [0, 0, 0],
  ];
  const move = bestTicTacToeMove(board, 1);
  assert.deepEqual(move, { r: 0, c: 2 });
  pass("tictactoe minimax wins");
}

// 2048 plans swipes
{
  const board = [
    [2, 2, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
  ];
  const dirs = plan2048Swipes(board, 3);
  assert.ok(dirs.length >= 1 && dirs.length <= 3);
  pass(`2048 swipe plan ${dirs.join(",")}`);
}

// 8-puzzle BFS
{
  const board = [
    [1, 2, 3],
    [4, 0, 6],
    [7, 5, 8],
  ];
  const path = solveSliding(board, 40);
  assert.ok(path && path.length > 0);
  pass(`8-puzzle path length ${path.length}`);
}

// GRID + visual cell/pad → element taps
{
  const grid = { x1: 50, y1: 80, x2: 950, y2: 800, rows: 9, cols: 9 };
  const elements = [
    { index: 2, className: "Visual", labels: ["cell 1,1"], id: "", x1: 50, y1: 80, x2: 150, y2: 180, flags: ["visual"] },
    { index: 5, className: "Visual", labels: ["4"], id: "", x1: 380, y1: 900, x2: 460, y2: 980, flags: ["visual"] },
  ];
  assert.equal(cellElementIndex(elements, 1, 1), 2);
  const pad = mergePadFromVisuals(
    Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9].map((d) => [String(d), [d * 100, 920]])),
    elements,
    grid,
  );
  assert.equal(pad["4"], 5);
  const extract = {
    game: "sudoku",
    grid_bounds: [0, 0, 100, 100],
    cells: OWNER_SUDOKU,
    pad,
  };
  const built = buildSudokuSolverResult(extract, elements, grid);
  assert.ok(built);
  assert.match(built.thought, /GRID/);
  assert.equal(built.actions[0].element, 2);
  assert.equal(built.actions[1].element, 5);
  pass("GRID+visual sudoku uses element taps");
}

// Invalid board not solvable; zoom helper
{
  const bad = OWNER_SUDOKU.map((row) => row.slice());
  bad[0][0] = 1;
  assert.equal(sudokuExtractIsValid(bad), false);
  const z = zoomGridAction({ x1: 50, y1: 80, x2: 950, y2: 800, rows: 9, cols: 9 });
  assert.equal(z.type, "zoom");
  assert.equal(z.x1, 50);
  pass("invalid sudoku rejected; zoom GRID action");
}

console.log("OK game-solvers");
