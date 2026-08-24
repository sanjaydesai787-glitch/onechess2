import { Chess } from "chess.js";

const PIECE_VALUE = {
  p: 1,
  n: 3,
  b: 3,
  r: 5,
  q: 9,
  k: 0,
};

/** @param {string} fen @param {boolean} forWhite */
export function countSideMaterial(fen, forWhite) {
  let game;
  try {
    game = new Chess(fen);
  } catch {
    return 0;
  }

  const board = game.board();
  let total = 0;
  for (const row of board) {
    for (const piece of row) {
      if (!piece) continue;
      if (forWhite && piece.color === "w") total += PIECE_VALUE[piece.type] ?? 0;
      if (!forWhite && piece.color === "b") total += PIECE_VALUE[piece.type] ?? 0;
    }
  }
  return total;
}

/** Material lost by the side that just moved (same ply), in pawns. */
export function netMaterialLossForMover(beforeFen, afterFen, isWhite) {
  if (!beforeFen || !afterFen) return 0;
  const before = countSideMaterial(beforeFen, isWhite);
  const after = countSideMaterial(afterFen, isWhite);
  return Math.max(0, before - after);
}

/**
 * @param {string} afterFen
 * @param {{ to?: string }} move
 * @param {boolean} isWhite
 */
export function isMovedPieceHung(afterFen, move, isWhite) {
  if (!afterFen || !move?.to) return false;

  let game;
  try {
    game = new Chess(afterFen);
  } catch {
    return false;
  }

  const piece = game.get(move.to);
  if (!piece) return false;

  const moverColor = isWhite ? "w" : "b";
  if (piece.color !== moverColor) return false;

  const opponent = isWhite ? "b" : "w";
  if (!game.isAttacked(move.to, opponent)) return false;

  return !game.isAttacked(move.to, moverColor);
}

/**
 * Raise CPL when material was lost or a piece was left hanging (feeds CPL tiers).
 * @param {{ cpLoss?: number, beforeFen?: string, afterFen?: string, move?: { to?: string, from?: string }, isWhite?: boolean }} input
 * @returns {number}
 */
export function effectiveCpLoss(input) {
  let cpLoss = Math.max(0, Number(input.cpLoss) || 0);

  if (!input.beforeFen || !input.afterFen) {
    return cpLoss;
  }

  const isWhite = Boolean(input.isWhite);
  const materialLoss = netMaterialLossForMover(input.beforeFen, input.afterFen, isWhite);
  if (materialLoss > 0) {
    cpLoss = Math.max(cpLoss, materialLoss * 100);
  }

  if (input.move && isMovedPieceHung(input.afterFen, input.move, isWhite)) {
    let game;
    try {
      game = new Chess(input.afterFen);
    } catch {
      return cpLoss;
    }
    const piece = game.get(input.move.to);
    const pieceValue = PIECE_VALUE[piece?.type] ?? 0;
    if (pieceValue >= 3) {
      cpLoss = Math.max(cpLoss, 300);
    } else if (pieceValue >= 1) {
      cpLoss = Math.max(cpLoss, 100);
    }
  }

  return cpLoss;
}
