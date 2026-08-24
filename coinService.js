import { isPremiumActive } from "./billingService.js";
import { ensureTicketFields } from "./ticketService.js";
import {
  DEFAULT_COIN_STAKE,
  getCoinStakeEconomics,
  resolveCoinStake,
} from "./coinStake.js";
import { quoteCustomCoinPack } from "./coinPackPricing.js";
export const SHOP_ITEMS = {
  "theme-midnight": {
    id: "theme-midnight",
    name: "Midnight Board",
    description: "Deep blue and charcoal squares for late-night games.",
    price: 50,
    category: "theme",
    themeId: "midnight",
  },
  "theme-forest": {
    id: "theme-forest",
    name: "Forest Board",
    description: "Moss green and bark brown natural tones.",
    price: 50,
    category: "theme",
    themeId: "forest",
  },
  "theme-slate": {
    id: "theme-slate",
    name: "Slate Board",
    description: "Cool gray minimalist style.",
    price: 50,
    category: "theme",
    themeId: "slate",
  },
  "theme-ocean": {
    id: "theme-ocean",
    name: "Ocean Board",
    description: "Seafoam and navy coastal palette.",
    price: 75,
    category: "theme",
    themeId: "ocean",
  },
  "puzzle-hint-single": {
    id: "puzzle-hint-single",
    name: "Puzzle Hint",
    description: "One hint credit for the puzzle board.",
    price: 25,
    category: "hint",
    hintAmount: 1,
  },
  "puzzle-hint-pack": {
    id: "puzzle-hint-pack",
    name: "Hint Pack (5)",
    description: "Five hint credits saved to your wallet.",
    price: 100,
    category: "hint",
    hintAmount: 5,
  },
};

export const GAME_ENTRY_COST = DEFAULT_COIN_STAKE;
export const ROOM_CREATE_COST = 10;
export const COIN_PACKS = {
  "pack-starter": {
    id: "pack-starter",
    name: "Starter Pack",
    description: "Enough for a board theme or a few puzzle hints.",
    coins: 100,
    priceLabel: "$0.99",
    priceCents: 99,
  },
  "pack-popular": {
    id: "pack-popular",
    name: "Popular Pack",
    description: "Best for unlocking themes and hint packs.",
    coins: 200,
    priceLabel: "$1.99",
    priceCents: 199,
    badge: "Popular",
  },
  "pack-mega": {
    id: "pack-mega",
    name: "Mega Pack",
    description: "Stock up for themes, hints, and coin matches.",
    coins: 400,
    priceLabel: "$3.99",
    priceCents: 399,
    badge: "Best value",
  },
};

export function getCoinPackCatalog() {
  return Object.values(COIN_PACKS);
}

export function purchaseCoinPackForPlayer(player, packId) {
  const pack = COIN_PACKS[packId];
  const p = ensureCoinFields(player);
  if (!pack) {
    return { ok: false, error: "pack_not_found", player: p };
  }
  return {
    ok: true,
    player: {
      ...p,
      coinBalance: p.coinBalance + pack.coins,
      coinLifetimePurchased: (p.coinLifetimePurchased || 0) + pack.coins,
    },
    pack,
  };
}

export function purchaseCustomCoinPackForPlayer(player, coins) {
  const p = ensureCoinFields(player);
  const quote = quoteCustomCoinPack(coins);
  if (quote.coins < 1) {
    return { ok: false, error: "invalid_amount", player: p, message: "Enter at least 1 coin." };
  }
  return {
    ok: true,
    player: {
      ...p,
      coinBalance: p.coinBalance + quote.coins,
      coinLifetimePurchased: (p.coinLifetimePurchased || 0) + quote.coins,
    },
    pack: {
      id: "pack-custom",
      name: "Custom Pack",
      coins: quote.coins,
      priceLabel: quote.priceLabel,
      priceCents: quote.priceCents,
      tierId: quote.tierId,
      tierName: quote.tierName,
    },
    quote,
  };
}

export function getShopCatalog() {
  return Object.values(SHOP_ITEMS);
}

export function ensureCoinFields(player) {
  const withTickets = ensureTicketFields(player);
  return {
    ...withTickets,
    coinBalance: typeof withTickets.coinBalance === "number" ? withTickets.coinBalance : 0,
    coinLifetimeEarned: typeof withTickets.coinLifetimeEarned === "number" ? withTickets.coinLifetimeEarned : 0,
    coinLifetimeSpent: typeof withTickets.coinLifetimeSpent === "number" ? withTickets.coinLifetimeSpent : 0,
    coinLifetimePurchased: typeof withTickets.coinLifetimePurchased === "number" ? withTickets.coinLifetimePurchased : 0,
    coinWinStreak: typeof withTickets.coinWinStreak === "number" ? withTickets.coinWinStreak : 0,
    coinCollectedGameKeys: Array.isArray(withTickets.coinCollectedGameKeys) ? withTickets.coinCollectedGameKeys : [],
    coinLastPlayedDate: withTickets.coinLastPlayedDate ?? null,
    ownedShopItems: Array.isArray(withTickets.ownedShopItems) ? withTickets.ownedShopItems : [],
    puzzleHints: typeof withTickets.puzzleHints === "number" ? withTickets.puzzleHints : 0,
    selectedBoardTheme: withTickets.selectedBoardTheme || "walnut",
  };
}

export function serializeCoinWallet(player) {
  const p = ensureCoinFields(player);
  return {
    balance: p.coinBalance,
    lifetimeEarned: p.coinLifetimeEarned,
    lifetimeSpent: p.coinLifetimeSpent,
    winStreak: p.coinWinStreak,
    ownedItems: p.ownedShopItems,
    puzzleHints: p.puzzleHints,
    selectedBoardTheme: p.selectedBoardTheme,
    ticketBalance: p.ticketBalance,
    ticketLifetimeConverted: p.ticketLifetimeConverted,
    ticketLifetimeRedeemed: p.ticketLifetimeRedeemed,
    ticketRedemptions: p.ticketRedemptions,
  };
}

function calculateCoinReward(params) {
  const {
    outcome,
    moveCount,
    resultText,
    aiMode,
    stakeMode = "coin",
    isPremium = false,
    coinStakeAmount = DEFAULT_COIN_STAKE,
  } = params;

  if (!isPremium) {
    return {
      total: 0,
      eligible: false,
      outcome,
      base: 0,
      moveBonus: 0,
      quickWinBonus: 0,
      firstGameBonus: 0,
      streakBonus: 0,
      reason: "Upgrade to Premium to earn coins.",
    };
  }

  if (aiMode) {
    return { total: 0, eligible: false, outcome, base: 0, moveBonus: 0, quickWinBonus: 0, firstGameBonus: 0, streakBonus: 0 };
  }

  if (stakeMode === "ranked") {
    return {
      base: 0,
      moveBonus: 0,
      quickWinBonus: 0,
      firstGameBonus: 0,
      streakBonus: 0,
      total: 0,
      outcome,
      eligible: false,
      reason: "Ranking-only game — no coin rewards.",
    };
  }

  const resignedEarly = moveCount < 5 && String(resultText || "").toLowerCase().includes("resign");
  if (resignedEarly || outcome === "unknown") {
    return { total: 0, eligible: false, outcome, base: 0, moveBonus: 0, quickWinBonus: 0, firstGameBonus: 0, streakBonus: 0 };
  }

  if (outcome === "loss") {
    const econ = getCoinStakeEconomics(coinStakeAmount);
    return {
      base: 0,
      moveBonus: 0,
      quickWinBonus: 0,
      firstGameBonus: 0,
      streakBonus: 0,
      total: 0,
      outcome,
      eligible: false,
      reason: `Lost ${econ.entryPerPlayer} coins — no payout.`,
      stakeAmount: econ.entryPerPlayer,
      platformFee: econ.platformFee,
    };
  }

  const econ = getCoinStakeEconomics(coinStakeAmount);
  if (outcome === "draw") {
    return {
      base: econ.drawRefundPerPlayer,
      moveBonus: 0,
      quickWinBonus: 0,
      firstGameBonus: 0,
      streakBonus: 0,
      total: econ.drawRefundPerPlayer,
      outcome,
      eligible: true,
      stakeAmount: econ.entryPerPlayer,
      platformFee: 0,
      reason: "Draw — your entry is refunded.",
    };
  }

  return {
    base: econ.winnerPayout,
    moveBonus: 0,
    quickWinBonus: 0,
    firstGameBonus: 0,
    streakBonus: 0,
    total: econ.winnerPayout,
    outcome,
    eligible: true,
    stakeAmount: econ.entryPerPlayer,
    platformFee: econ.platformFee,
  };
}

export function chargeRoomCreationForPlayer(username, findPlayerFn, savePlayerFn) {
  const player = findPlayerFn(username);
  if (!player) {
    return { ok: true, charged: false };
  }

  if (!isPremiumActive(player)) {
    return { ok: true, charged: false };
  }

  const p = ensureCoinFields(player);
  if ((p.coinBalance || 0) < ROOM_CREATE_COST) {
    return {
      ok: false,
      message: `You need ${ROOM_CREATE_COST} coins to create a room.`,
    };
  }

  const next = {
    ...p,
    coinBalance: p.coinBalance - ROOM_CREATE_COST,
    coinLifetimeSpent: (p.coinLifetimeSpent || 0) + ROOM_CREATE_COST,
  };
  savePlayerFn(next);
  return { ok: true, charged: true, player: next };
}

export function chargeGameEntryForRoom(room, findPlayerFn, savePlayerFn) {
  if (room.stakeMode !== "coin" || room.entryCharged) {
    return { ok: true };
  }

  const entryCost = resolveCoinStake(room.coinStakeAmount);
  room.coinStakeAmount = entryCost;

  const names = [room.white?.name, room.black?.name].filter(Boolean);
  for (const username of names) {
    const player = findPlayerFn(username);
    if (!player) {
      return { ok: false, message: "Coin games require registered accounts with enough balance." };
    }
    if ((player.coinBalance || 0) < entryCost) {
      return { ok: false, message: `${username} needs ${entryCost} coins to play this game.` };
    }
  }

  for (const username of names) {
    const player = findPlayerFn(username);
    if (!player) continue;
    player.coinBalance = (player.coinBalance || 0) - entryCost;
    player.coinLifetimeSpent = (player.coinLifetimeSpent || 0) + entryCost;
    savePlayerFn(player);
  }

  room.entryCharged = true;
  return { ok: true, coinStakeAmount: entryCost };
}

export function collectCoinsForPlayer(player, { gameKey, outcome, moveCount, resultText, aiMode, stakeMode = "coin", coinStakeAmount = DEFAULT_COIN_STAKE, roomId = null }) {
  const p = ensureCoinFields(player);
  if (!gameKey || p.coinCollectedGameKeys.includes(gameKey)) {
    return { player: p, collected: false, reward: { total: 0, eligible: false, outcome } };
  }

  const today = new Date().toISOString().slice(0, 10);
  const isFirstGameToday = p.coinLastPlayedDate !== today;
  const reward = calculateCoinReward({
    outcome,
    moveCount,
    resultText,
    isFirstGameToday,
    winStreakBefore: p.coinWinStreak,
    aiMode: Boolean(aiMode),
    stakeMode,
    isPremium: isPremiumActive(p),
    coinStakeAmount: resolveCoinStake(coinStakeAmount),
  });

  if (!reward.eligible || reward.total <= 0) {
    return { player: p, collected: false, reward };
  }

  const nextStreak = reward.outcome === "win" ? p.coinWinStreak + 1 : 0;
  const nextPlayer = {
    ...p,
    coinBalance: p.coinBalance + reward.total,
    coinLifetimeEarned: p.coinLifetimeEarned + reward.total,
    coinWinStreak: nextStreak,
    coinLastPlayedDate: today,
    coinCollectedGameKeys: [...p.coinCollectedGameKeys, gameKey].slice(-200),
  };

  return { player: nextPlayer, collected: true, reward };
}

export function spendCoinAmountForPlayer(player, amount) {
  const p = ensureCoinFields(player);
  const cost = Math.max(0, Math.floor(Number(amount) || 0));
  if (cost === 0) {
    return { ok: true, player: p, spent: 0 };
  }
  if ((p.coinBalance || 0) < cost) {
    return { ok: false, error: "insufficient_coins", player: p, spent: 0, have: p.coinBalance || 0 };
  }
  return {
    ok: true,
    spent: cost,
    player: {
      ...p,
      coinBalance: p.coinBalance - cost,
      coinLifetimeSpent: (p.coinLifetimeSpent || 0) + cost,
    },
  };
}

export function transferCoinsBetweenPlayers(sender, recipient, amount) {
  const from = ensureCoinFields(sender);
  const to = ensureCoinFields(recipient);
  const transferAmount = Math.floor(Number(amount) || 0);

  if (transferAmount < 1) {
    return { ok: false, error: "invalid_amount", message: "Enter at least 1 coin to send." };
  }

  if (from.username.toLowerCase() === to.username.toLowerCase()) {
    return { ok: false, error: "self_transfer", message: "You cannot send coins to yourself." };
  }

  if ((from.coinBalance || 0) < transferAmount) {
    return {
      ok: false,
      error: "insufficient_coins",
      have: from.coinBalance || 0,
      message: `You need ${transferAmount} coins (you have ${from.coinBalance || 0}).`,
    };
  }

  if (!isPremiumActive(to)) {
    return {
      ok: false,
      error: "recipient_not_premium",
      message: "Only Premium members can receive coin gifts. Free signup accounts cannot receive transfers.",
    };
  }

  const nextSender = {
    ...from,
    coinBalance: from.coinBalance - transferAmount,
    coinLifetimeSpent: (from.coinLifetimeSpent || 0) + transferAmount,
    coinLifetimeGifted: (from.coinLifetimeGifted || 0) + transferAmount,
  };

  const nextRecipient = {
    ...to,
    coinBalance: (to.coinBalance || 0) + transferAmount,
    coinLifetimeEarned: (to.coinLifetimeEarned || 0) + transferAmount,
    coinLifetimeReceived: (to.coinLifetimeReceived || 0) + transferAmount,
  };

  return {
    ok: true,
    amount: transferAmount,
    sender: nextSender,
    recipient: nextRecipient,
    recipientUsername: to.username,
  };
}

export function spendCoinsForPlayer(player, itemId) {
  const item = SHOP_ITEMS[itemId];
  const p = ensureCoinFields(player);
  if (!item) {
    return { ok: false, error: "item_not_found", player: p };
  }
  if (p.coinBalance < item.price) {
    return { ok: false, error: "insufficient_coins", player: p };
  }

  if (item.category === "theme") {
    if (p.ownedShopItems.includes(item.id)) {
      return { ok: false, error: "already_owned", player: p };
    }
    return {
      ok: true,
      player: {
        ...p,
        coinBalance: p.coinBalance - item.price,
        coinLifetimeSpent: p.coinLifetimeSpent + item.price,
        ownedShopItems: [...p.ownedShopItems, item.id],
        selectedBoardTheme: item.themeId,
      },
      item,
    };
  }

  if (item.category === "hint") {
    return {
      ok: true,
      player: {
        ...p,
        coinBalance: p.coinBalance - item.price,
        coinLifetimeSpent: p.coinLifetimeSpent + item.price,
        puzzleHints: p.puzzleHints + (item.hintAmount || 1),
      },
      item,
    };
  }

  return { ok: false, error: "unsupported_item", player: p };
}

export function equipBoardTheme(player, themeId) {
  const p = ensureCoinFields(player);
  const ownedThemeIds = p.ownedShopItems
    .map((id) => SHOP_ITEMS[id]?.themeId)
    .filter(Boolean);
  if (themeId !== "walnut" && !ownedThemeIds.includes(themeId)) {
    return { ok: false, error: "theme_not_owned", player: p };
  }
  return { ok: true, player: { ...p, selectedBoardTheme: themeId } };
}

export function resolveOutcomeFromPayload(resultText, username, whiteName, blackName) {
  const result = String(resultText || "").toLowerCase();
  const user = String(username || "").trim().toLowerCase();
  if (!user || !result) return "unknown";

  if (result.includes("draw") || result.includes("stalemate")) return "draw";

  const white = String(whiteName || "").trim().toLowerCase();
  const black = String(blackName || "").trim().toLowerCase();
  const userIsWhite = white === user;
  const userIsBlack = black === user;

  if (result.includes("win")) {
    if (result.includes(user)) return "win";
    if (userIsWhite && result.includes("white")) return "win";
    if (userIsBlack && result.includes("black")) return "win";
    if (white && result.includes(white)) return userIsWhite ? "win" : userIsBlack ? "loss" : "unknown";
    if (black && result.includes(black)) return userIsBlack ? "win" : userIsWhite ? "loss" : "unknown";
    if (userIsWhite || userIsBlack) return "loss";
  }

  return "unknown";
}

export const GAME_HINT_PACK_COST = 5;
export const GAME_HINT_LIMIT = 3;

function trimGameHintUsage(usage) {
  const entries = Object.entries(usage && typeof usage === "object" ? usage : {});
  if (entries.length <= 40) return Object.fromEntries(entries);
  return Object.fromEntries(entries.slice(-40));
}

export function consumeGameHintForPlayer(player, roomId) {
  const p = ensureCoinFields(player);
  const gameKey = String(roomId || "").trim();
  if (!gameKey) {
    return { ok: false, error: "game_required", message: "Join a game to use hints.", player: p };
  }

  const usage = trimGameHintUsage(p.gameHintUsage);
  const current = usage[gameKey] && typeof usage[gameKey] === "object"
    ? usage[gameKey]
    : { used: 0, paid: false };
  const used = Math.max(0, Math.floor(Number(current.used) || 0));
  const paid = Boolean(current.paid);

  if (used >= GAME_HINT_LIMIT) {
    return {
      ok: false,
      error: "hint_limit",
      message: `Only ${GAME_HINT_LIMIT} hints are allowed in a game.`,
      player: p,
      used,
      remaining: 0,
    };
  }

  let nextPlayer = p;
  let charged = 0;
  if (!paid) {
    if ((p.coinBalance || 0) < GAME_HINT_PACK_COST) {
      return {
        ok: false,
        error: "insufficient_coins",
        message: `You need ${GAME_HINT_PACK_COST} coins for 3 hints.`,
        player: p,
        have: p.coinBalance || 0,
      };
    }
    nextPlayer = {
      ...p,
      coinBalance: p.coinBalance - GAME_HINT_PACK_COST,
      coinLifetimeSpent: (p.coinLifetimeSpent || 0) + GAME_HINT_PACK_COST,
    };
    charged = GAME_HINT_PACK_COST;
  }

  const nextUsed = used + 1;
  const remaining = GAME_HINT_LIMIT - nextUsed;
  nextPlayer = {
    ...nextPlayer,
    gameHintUsage: {
      ...usage,
      [gameKey]: { used: nextUsed, paid: true },
    },
  };

  return {
    ok: true,
    player: nextPlayer,
    used: nextUsed,
    remaining,
    charged,
    limit: GAME_HINT_LIMIT,
  };
}

export function payInstantHint(player) {
  const p = ensureCoinFields(player);
  const cost = 25;
  if (p.coinBalance < cost) {
    return { ok: false, error: "insufficient_coins", player: p };
  }
  return {
    ok: true,
    player: {
      ...p,
      coinBalance: p.coinBalance - cost,
      coinLifetimeSpent: p.coinLifetimeSpent + cost,
    },
  };
}

export function usePuzzleHint(player) {
  const p = ensureCoinFields(player);
  if (p.puzzleHints <= 0) {
    return { ok: false, error: "no_hints", player: p };
  }
  return {
    ok: true,
    player: { ...p, puzzleHints: p.puzzleHints - 1 },
  };
}
