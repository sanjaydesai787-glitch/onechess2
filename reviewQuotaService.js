import { isPremiumActive } from "./billingService.js";

export const FREE_DAILY_GAME_REVIEWS = 1;

export function getReviewDayKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

export function getNextUtcMidnightIso(date = new Date()) {
  const next = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1));
  return next.toISOString();
}

export function getGameReviewQuota(player) {
  if (!player) {
    return {
      allowed: false,
      remaining: 0,
      isPremium: false,
      unlimited: false,
      reason: "auth_required",
      dailyLimit: FREE_DAILY_GAME_REVIEWS,
      usedToday: 0,
      resetsAt: getNextUtcMidnightIso(),
    };
  }

  if (isPremiumActive(player)) {
    return {
      allowed: true,
      remaining: null,
      isPremium: true,
      unlimited: true,
      reason: null,
      dailyLimit: null,
      usedToday: 0,
      resetsAt: null,
    };
  }

  const today = getReviewDayKey();
  const usedToday = player.lastGameReviewDate === today ? 1 : 0;
  const remaining = Math.max(0, FREE_DAILY_GAME_REVIEWS - usedToday);

  return {
    allowed: remaining > 0,
    remaining,
    isPremium: false,
    unlimited: false,
    reason: remaining > 0 ? null : "review_daily_limit",
    dailyLimit: FREE_DAILY_GAME_REVIEWS,
    usedToday,
    resetsAt: getNextUtcMidnightIso(),
  };
}

export function consumeGameReview(player) {
  if (!player || isPremiumActive(player)) {
    return player;
  }
  return {
    ...player,
    lastGameReviewDate: getReviewDayKey(),
  };
}
