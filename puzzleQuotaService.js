import { isPremiumActive } from "./billingService.js";
import { getReviewDayKey, getNextUtcMidnightIso } from "./reviewQuotaService.js";

/** Free registered accounts (signup, no plan). */
export const FREE_SIGNUP_PUZZLE_LIMIT = 3;

/** Premium Monthly — puzzles per UTC day. */
export const PREMIUM_MONTHLY_DAILY_PUZZLES = 100;

export function getPuzzleQuota(player) {
  const resetsAt = getNextUtcMidnightIso();

  if (!player) {
    return {
      allowed: false,
      remaining: 0,
      tier: "guest",
      unlimited: false,
      lifetimeLimit: null,
      lifetimeUsed: 0,
      dailyLimit: null,
      usedToday: 0,
      reason: "auth_required",
      message: "Sign up to solve puzzles.",
      resetsAt,
      upgradePlan: "monthly",
    };
  }

  if (isPremiumActive(player)) {
    const plan = player.premiumPlan === "yearly" ? "yearly" : "monthly";
    if (plan === "yearly" || player.premiumPlan === "lifetime") {
      return {
        allowed: true,
        remaining: null,
        tier: "yearly",
        unlimited: true,
        lifetimeLimit: null,
        lifetimeUsed: player.puzzleLifetimeSolves || 0,
        dailyLimit: null,
        usedToday: 0,
        reason: null,
        message: null,
        resetsAt: null,
        upgradePlan: null,
        premiumPlan: plan,
      };
    }

    const today = getReviewDayKey();
    const usedToday = player.puzzleSolvesDate === today ? (player.puzzleSolvesToday || 0) : 0;
    const remaining = Math.max(0, PREMIUM_MONTHLY_DAILY_PUZZLES - usedToday);

    return {
      allowed: remaining > 0,
      remaining,
      tier: "monthly",
      unlimited: false,
      lifetimeLimit: null,
      lifetimeUsed: player.puzzleLifetimeSolves || 0,
      dailyLimit: PREMIUM_MONTHLY_DAILY_PUZZLES,
      usedToday,
      reason: remaining > 0 ? null : "puzzle_daily_limit",
      message:
        remaining > 0
          ? null
          : `Daily limit reached (${PREMIUM_MONTHLY_DAILY_PUZZLES}/day). Upgrade to Yearly for unlimited puzzles.`,
      resetsAt,
      upgradePlan: "yearly",
      premiumPlan: "monthly",
    };
  }

  const lifetimeUsed = player.puzzleLifetimeSolves || 0;
  const remaining = Math.max(0, FREE_SIGNUP_PUZZLE_LIMIT - lifetimeUsed);

  return {
    allowed: remaining > 0,
    remaining,
    tier: "free",
    unlimited: false,
    lifetimeLimit: FREE_SIGNUP_PUZZLE_LIMIT,
    lifetimeUsed,
    dailyLimit: null,
    usedToday: 0,
    reason: remaining > 0 ? null : "puzzle_free_limit",
    message:
      remaining > 0
        ? null
        : `Free account limit reached (${FREE_SIGNUP_PUZZLE_LIMIT} puzzles). Upgrade to Premium for 100/day or Yearly for unlimited.`,
    resetsAt: null,
    upgradePlan: "monthly",
    premiumPlan: null,
  };
}

export function consumePuzzleSolve(player) {
  if (!player) {
    return { ok: false, player: null, error: "auth_required" };
  }

  const quota = getPuzzleQuota(player);
  if (!quota.allowed) {
    return { ok: false, player, error: quota.reason || "puzzle_limit", quota };
  }

  if (quota.unlimited) {
    return {
      ok: true,
      player: {
        ...player,
        puzzleLifetimeSolves: (player.puzzleLifetimeSolves || 0) + 1,
      },
      quota: getPuzzleQuota({
        ...player,
        puzzleLifetimeSolves: (player.puzzleLifetimeSolves || 0) + 1,
      }),
    };
  }

  if (quota.tier === "free") {
    const next = {
      ...player,
      puzzleLifetimeSolves: (player.puzzleLifetimeSolves || 0) + 1,
    };
    return { ok: true, player: next, quota: getPuzzleQuota(next) };
  }

  const today = getReviewDayKey();
  const usedToday =
    player.puzzleSolvesDate === today ? (player.puzzleSolvesToday || 0) + 1 : 1;
  const next = {
    ...player,
    puzzleLifetimeSolves: (player.puzzleLifetimeSolves || 0) + 1,
    puzzleSolvesDate: today,
    puzzleSolvesToday: usedToday,
  };
  return { ok: true, player: next, quota: getPuzzleQuota(next) };
}

export function canPlayCoinStake(player) {
  if (!player) return false;
  return isPremiumActive(player);
}
