/** Shared opening book used by client analysis and server review. */

export const OPENING_MOVE_STRINGS = [
  "1.e4 e5 2.Nf3 Nc6 3.Bc4",
  "1.e4 e5 2.Nf3 Nc6 3.Bb5",
  "1.e4 e5 2.Nf3 Nc6 3.d4",
  "1.e4 c5",
  "1.e4 e6",
  "1.e4 c6",
  "1.d4 d5 2.c4",
  "1.d4 d5 2.c4 c6",
  "1.d4 d5 2.Bf4",
  "1.d4 Nf6 2.c4 g6",
  "1.d4 Nf6 2.c4 e6 3.Nc3 Bb4",
  "1.d4 Nf6 2.c4 g6 3.Nc3 d5",
  "1.c4",
  "1.Nf3",
  "1.Nf3 d5 2.g3",
  "1.e4 e5 2.f4",
  "1.e4 e5 2.Nf3 Nc6 3.Bc4 Bc5 4.b4",
  "1.d4 d5 2.c4 dxc4",
  "1.e4 e5 2.Nf3 Nc6",
  "1.e4 e5 2.Nf3",
  "1.e4 e5",
  "1.d4 d5",
  "1.d4 Nf6",
  "1.d4 Nf6 2.c4",
  "1.d4 Nf6 2.c4 e6",
  "1.d4 Nf6 2.c4 e6 3.Nc3",
  "1.d4 d5 2.c4 e6",
  "1.d4 d5 2.Nf4",
  "1.e4 e5 2.Nc3",
  "1.e4 e5 2.Bc4",
];

export const OPENING_BOOK_MAX_PLY = 24;

export function parseOpeningSanMoves(movesString) {
  return movesString
    .replace(/\d+\./g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function normalizeSan(san) {
  return String(san || "").replace(/[+#!?]/g, "");
}

const BOOK_LINES = OPENING_MOVE_STRINGS.map(parseOpeningSanMoves);

export function isBookMove(moveHistory) {
  if (!Array.isArray(moveHistory) || !moveHistory.length) return false;
  if (moveHistory.length > OPENING_BOOK_MAX_PLY) return false;

  const history = moveHistory.map(normalizeSan);
  return BOOK_LINES.some((line) => {
    if (history.length > line.length) return false;
    return history.every((move, index) => normalizeSan(line[index]) === move);
  });
}
