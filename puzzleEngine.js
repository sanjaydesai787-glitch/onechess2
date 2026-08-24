import { Chess } from "chess.js";

function parseUciMoves(raw) {
  return (raw || "")
    .split(/\s+/)
    .map((move) => move.trim().toLowerCase())
    .filter((move) => /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(move));
}

function isUciMoveToken(token) {
  return /^[a-h][1-8][a-h][1-8][qrbn]?$/i.test(token);
}

function sanitizeSolutionToken(token) {
  return token
    .trim()
    .replace(/^\d+\.{1,3}/, "")
    .replace(/[!?+#]+$/g, "")
    .replace(/\u2026/g, "")
    .trim();
}

function applyUci(game, uci) {
  const from = uci.slice(0, 2);
  const to = uci.slice(2, 4);
  const promotion = uci.length > 4 ? uci.slice(4, 5).toLowerCase() : undefined;
  try {
    return !!game.move({ from, to, promotion });
  } catch {
    return false;
  }
}

function verifyLine(fen, moves) {
  const game = new Chess(fen);
  for (const uci of moves) {
    if (!applyUci(game, uci)) return false;
  }
  return true;
}

export function normalizePuzzlePosition(fen, moves) {
  if (!fen || !moves?.length) return null;
  try {
    new Chess(fen);
  } catch {
    return null;
  }

  if (moves.length >= 2) {
    const setupGame = new Chess(fen);
    if (applyUci(setupGame, moves[0])) {
      const line = moves.slice(1);
      if (line.length > 0 && verifyLine(setupGame.fen(), line)) {
        return { displayFen: setupGame.fen(), line };
      }
    }
  }

  if (verifyLine(fen, moves)) {
    return { displayFen: fen, line: moves };
  }

  if (moves.length === 1 && applyUci(new Chess(fen), moves[0])) {
    return { displayFen: fen, line: moves };
  }

  return null;
}

export function getRawSolutionMoves(entry) {
  if (!entry) return [];

  if (Array.isArray(entry.solutionMoves) && entry.solutionMoves.length > 0) {
    const normalized = entry.solutionMoves
      .map((move) => String(move || "").trim().toLowerCase())
      .filter((move) => isUciMoveToken(move));
    if (normalized.length > 0) return normalized;
  }

  const game = new Chess(entry.fen || "start");
  const tokens = (entry.solution || "").split(/\s+/);
  const expected = [];

  for (const rawToken of tokens) {
    const cleaned = sanitizeSolutionToken(String(rawToken || ""));
    if (!cleaned) continue;
    if (["1-0", "0-1", "1/2-1/2", "*"].includes(cleaned)) continue;

    if (isUciMoveToken(cleaned)) {
      const from = cleaned.slice(0, 2);
      const to = cleaned.slice(2, 4);
      const promotion = cleaned.length > 4 ? cleaned.slice(4, 5).toLowerCase() : undefined;
      if (applyUci(game, `${from}${to}${promotion || ""}`)) {
        expected.push(`${from}${to}${promotion || ""}`.toLowerCase());
      }
      continue;
    }

    try {
      const sanMove = game.move(cleaned, { strict: false });
      if (sanMove) {
        expected.push(`${sanMove.from}${sanMove.to}${sanMove.promotion || ""}`.toLowerCase());
      }
    } catch {
      // ignore invalid SAN
    }
  }

  if (expected.length > 0) return expected;
  return parseUciMoves(entry.solution);
}

export function isValidPuzzleRecord(entry) {
  const moves = getRawSolutionMoves(entry);
  return normalizePuzzlePosition(entry.fen, moves) !== null;
}

export function sanLineToUci(fen, sanMoves) {
  const game = new Chess(fen);
  const uci = [];
  for (const san of sanMoves) {
    try {
      const move = game.move(san, { strict: false });
      if (!move) break;
      uci.push(`${move.from}${move.to}${move.promotion || ""}`.toLowerCase());
    } catch {
      break;
    }
  }
  return uci;
}

function sideToMoveLabel(fen) {
  try {
    return new Chess(fen).turn() === "w" ? "White" : "Black";
  } catch {
    return "White";
  }
}

function resolveDisplayState(puzzle) {
  const rawMoves = getRawSolutionMoves(puzzle);
  const normalized = normalizePuzzlePosition(puzzle.fen, rawMoves);
  if (normalized) {
    return {
      displayFen: normalized.displayFen,
      targetPlies: Math.max(2, Math.min(12, normalized.line.length || 4)),
    };
  }

  try {
    new Chess(puzzle.fen);
    return {
      displayFen: puzzle.fen,
      targetPlies: Math.max(2, Math.min(12, rawMoves.length || 4)),
    };
  } catch {
    return null;
  }
}

export async function correctPuzzleWithEngine(enginePath, puzzle, buildEngineOptimalLine, options = {}) {
  if (!puzzle?.fen) return null;

  const movetime = Math.max(40, Math.min(160, Number(options.movetime) || 90));
  const state = resolveDisplayState(puzzle);
  if (!state) return null;

  const { displayFen, targetPlies } = state;
  const sanLine = await buildEngineOptimalLine(enginePath, {
    startFen: displayFen,
    maxPlies: targetPlies,
    movetime,
  });

  if (!Array.isArray(sanLine) || sanLine.length === 0) return null;

  const uciLine = sanLineToUci(displayFen, sanLine);
  if (uciLine.length === 0 || !verifyLine(displayFen, uciLine)) return null;

  const side = sideToMoveLabel(displayFen);
  return {
    ...puzzle,
    fen: displayFen,
    solution: uciLine.join(" "),
    solutionMoves: uciLine,
    position: `${side} to move`,
    description: puzzle.description || `${side} to move — find the best continuation.`,
    engineVerified: true,
    engineCorrectedAt: new Date().toISOString(),
  };
}

export async function correctPuzzleBatch(enginePath, puzzles, buildEngineOptimalLine, options = {}) {
  const corrected = [];
  let fixed = 0;
  let dropped = 0;

  for (const puzzle of puzzles) {
    if (puzzle?.engineVerified && isValidPuzzleRecord(puzzle)) {
      corrected.push(puzzle);
      continue;
    }

    try {
      const next = await correctPuzzleWithEngine(enginePath, puzzle, buildEngineOptimalLine, options);
      if (next && isValidPuzzleRecord(next)) {
        corrected.push(next);
        fixed += 1;
      } else {
        dropped += 1;
      }
    } catch {
      dropped += 1;
    }
  }

  return { puzzles: corrected, fixed, dropped, total: puzzles.length };
}
