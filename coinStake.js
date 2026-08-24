/** Minimum coins each player must stake in a coin match. */
export const MIN_COIN_STAKE = 50;

/** Default stake when none is chosen. */
export const DEFAULT_COIN_STAKE = 50;

/** Preset stake tiers shown in the UI. */
export const PRESET_COIN_STAKES = [50, 100, 500, 1000];

/** OneChess keeps 25% of the total pool (both entries combined). */
export const PLATFORM_FEE_RATE = 0.25;

export function normalizeCoinStake(amount) {
  const value = Math.floor(Number(amount) || 0);
  if (value < MIN_COIN_STAKE) return null;
  return value;
}

export function resolveCoinStake(amount) {
  return normalizeCoinStake(amount) ?? DEFAULT_COIN_STAKE;
}

/** Economics for a head-to-head coin match (each player pays `entryPerPlayer`). */
export function getCoinStakeEconomics(entryPerPlayer) {
  const entry = resolveCoinStake(entryPerPlayer);
  const totalPool = entry * 2;
  const platformFee = Math.floor(totalPool * PLATFORM_FEE_RATE);
  const winnerPayout = totalPool - platformFee;

  return {
    entryPerPlayer: entry,
    totalPool,
    platformFee,
    winnerPayout,
    loserPayout: 0,
    drawRefundPerPlayer: entry,
  };
}

export function formatCoinStakeLabel(entryPerPlayer) {
  const econ = getCoinStakeEconomics(entryPerPlayer);
  return `${econ.entryPerPlayer} each · Win ${econ.winnerPayout} · ONECHESS fee ${econ.platformFee}`;
}
