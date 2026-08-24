/** Centipawn-loss move classification shared by client and server. */

import { effectiveCpLoss } from "./materialBlunder.js";

export const CPL_THRESHOLDS = {
  best: 10,
  excellent: 20,
  great: 35,
  good: 50,
  inaccuracy: 100,
  mistake: 300,
};

/** @typedef {"book"|"best"|"excellent"|"great"|"good"|"inaccuracy"|"mistake"|"blunder"} MoveQualityCategory */

/**
 * @param {number} cpLoss
 * @returns {Exclude<MoveQualityCategory, "book">}
 */
export function classifyCpLoss(cpLoss) {
  const loss = Math.max(0, Number(cpLoss) || 0);
  if (loss <= CPL_THRESHOLDS.best) return "best";
  if (loss <= CPL_THRESHOLDS.excellent) return "excellent";
  if (loss <= CPL_THRESHOLDS.great) return "great";
  if (loss <= CPL_THRESHOLDS.good) return "good";
  if (loss <= CPL_THRESHOLDS.inaccuracy) return "inaccuracy";
  if (loss <= CPL_THRESHOLDS.mistake) return "mistake";
  return "blunder";
}

/**
 * Classify a move using CPL and material / hanging-piece overrides.
 * @param {{ cpLoss?: number, beforeFen?: string, afterFen?: string, move?: { to?: string, from?: string }, isWhite?: boolean }} input
 * @returns {Exclude<MoveQualityCategory, "book">}
 */
export function classifyMoveQuality(input) {
  const cpLoss = effectiveCpLoss(input);
  return classifyCpLoss(cpLoss);
}

/** @param {MoveQualityCategory} category */
export function moveQualityLabel(category) {
  switch (category) {
    case "book":
      return "Book";
    case "best":
      return "Best";
    case "excellent":
      return "Excellent";
    case "great":
      return "Great";
    case "good":
      return "Good";
    case "inaccuracy":
      return "Inaccuracy";
    case "mistake":
      return "Mistake";
    case "blunder":
      return "Blunder";
    default:
      return String(category);
  }
}

/** @param {{ blunder?: number, mistake?: number }} stats */
export function countCriticalErrors(stats) {
  return (stats.blunder ?? 0) + (stats.mistake ?? 0);
}

/** @param {Record<string, number>} stats */
export function computeAccuracyPercentFromStats(stats, totalMoves) {
  if (!totalMoves) return 0;
  const positive =
    (stats.book ?? 0)
    + (stats.best ?? 0)
    + (stats.excellent ?? 0)
    + (stats.great ?? 0)
    + (stats.good ?? 0);
  return Math.round((positive / totalMoves) * 100);
}
