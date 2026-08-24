/**
 * Invite-a-friend coin rewards (Premium earners only).
 * - Signup: referrer +25 if Premium (max 5 / day)
 * - Friend's first multiplayer game: referrer +50 if Premium; friend +25 if Premium (once)
 */

import { isPremiumActive } from "./billingService.js";

export const REFERRAL_SIGNUP_REWARD = 25;
export const REFERRAL_FIRST_GAME_REFERRER = 50;
export const REFERRAL_FIRST_GAME_FRIEND = 25;
export const REFERRAL_SIGNUP_DAILY_CAP = 5;

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function credit(player, amount) {
  const next = { ...player };
  next.coinBalance = (next.coinBalance || 0) + amount;
  next.coinLifetimeEarned = (next.coinLifetimeEarned || 0) + amount;
  return next;
}

/**
 * Attach referral on signup and optionally pay the referrer (Premium only).
 */
export function applyReferralOnSignup(newPlayer, referrerUsername, findPlayerFn, savePlayerFn) {
  const invitee = String(newPlayer?.username || "").trim();
  const referrerName = String(referrerUsername || "").trim();
  if (!invitee || !referrerName) {
    return { player: newPlayer, referrer: null, signupRewardPaid: false };
  }
  if (invitee.toLowerCase() === referrerName.toLowerCase()) {
    return { player: newPlayer, referrer: null, signupRewardPaid: false, error: "self_referral" };
  }

  const referrer = findPlayerFn(referrerName);
  if (!referrer) {
    return { player: newPlayer, referrer: null, signupRewardPaid: false, error: "referrer_not_found" };
  }

  let player = {
    ...newPlayer,
    referredBy: referrer.username,
    referralSignupRewarded: false,
    referralFirstGameRewarded: false,
  };

  const day = todayKey();
  let signupClaims = referrer.referralSignupClaims || { date: day, count: 0 };
  if (signupClaims.date !== day) {
    signupClaims = { date: day, count: 0 };
  }

  let signupRewardPaid = false;
  let updatedReferrer = { ...referrer, referralSignupClaims: signupClaims };

  const canEarn = isPremiumActive(referrer) && signupClaims.count < REFERRAL_SIGNUP_DAILY_CAP;
  if (canEarn) {
    updatedReferrer = credit(updatedReferrer, REFERRAL_SIGNUP_REWARD);
    updatedReferrer.referralSignupClaims = {
      date: day,
      count: signupClaims.count + 1,
    };
    updatedReferrer.referralSignupTotal = (updatedReferrer.referralSignupTotal || 0) + 1;
    player = { ...player, referralSignupRewarded: true };
    signupRewardPaid = true;
    savePlayerFn(updatedReferrer);
  } else {
    // Keep claim counter date so Premium upgrade later doesn't reset the day bucket oddly.
    savePlayerFn(updatedReferrer);
  }

  savePlayerFn(player);
  return {
    player,
    referrer: updatedReferrer,
    signupRewardPaid,
    signupReward: signupRewardPaid ? REFERRAL_SIGNUP_REWARD : 0,
    skippedReason: signupRewardPaid
      ? null
      : !isPremiumActive(referrer)
        ? "referrer_not_premium"
        : "daily_cap",
  };
}

/**
 * After a finished multiplayer game, pay first-game referral bonuses once (Premium only).
 */
export function applyReferralFirstGameRewards(username, findPlayerFn, savePlayerFn) {
  const name = String(username || "").trim();
  if (!name) return { paid: false };

  const player = findPlayerFn(name);
  if (!player || !player.referredBy || player.referralFirstGameRewarded) {
    return { paid: false };
  }

  const referrer = findPlayerFn(player.referredBy);
  let invitee = { ...player, referralFirstGameRewarded: true };
  let friendReward = 0;
  let referrerReward = 0;
  let updatedReferrer = null;
  let anyPaid = false;

  if (isPremiumActive(invitee)) {
    invitee = credit(invitee, REFERRAL_FIRST_GAME_FRIEND);
    friendReward = REFERRAL_FIRST_GAME_FRIEND;
    anyPaid = true;
  }
  savePlayerFn(invitee);

  if (referrer && isPremiumActive(referrer)) {
    updatedReferrer = credit(referrer, REFERRAL_FIRST_GAME_REFERRER);
    updatedReferrer.referralFirstGameTotal = (updatedReferrer.referralFirstGameTotal || 0) + 1;
    referrerReward = REFERRAL_FIRST_GAME_REFERRER;
    anyPaid = true;
    savePlayerFn(updatedReferrer);
  }

  return {
    paid: anyPaid,
    invitee,
    referrer: updatedReferrer,
    friendReward,
    referrerReward,
  };
}

export function buildInviteCode(username) {
  return String(username || "").trim();
}

export function getReferralStats(player) {
  if (!player) {
    return {
      inviteCode: "",
      signupTotal: 0,
      firstGameTotal: 0,
      signupClaimsToday: 0,
      dailyCap: REFERRAL_SIGNUP_DAILY_CAP,
      premiumRequired: true,
      canEarn: false,
      rewards: {
        signup: REFERRAL_SIGNUP_REWARD,
        firstGameReferrer: REFERRAL_FIRST_GAME_REFERRER,
        firstGameFriend: REFERRAL_FIRST_GAME_FRIEND,
      },
    };
  }
  const day = todayKey();
  const claims = player.referralSignupClaims || { date: day, count: 0 };
  const premium = isPremiumActive(player);
  return {
    inviteCode: player.username,
    signupTotal: player.referralSignupTotal || 0,
    firstGameTotal: player.referralFirstGameTotal || 0,
    signupClaimsToday: claims.date === day ? claims.count : 0,
    dailyCap: REFERRAL_SIGNUP_DAILY_CAP,
    premiumRequired: true,
    canEarn: premium,
    rewards: {
      signup: REFERRAL_SIGNUP_REWARD,
      firstGameReferrer: REFERRAL_FIRST_GAME_REFERRER,
      firstGameFriend: REFERRAL_FIRST_GAME_FRIEND,
    },
  };
}
