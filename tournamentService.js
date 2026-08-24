import { isPremiumActive } from "./billingService.js";
import { spendCoinAmountForPlayer } from "./coinService.js";
import { MIN_COIN_STAKE, resolveCoinStake } from "./coinStake.js";

const DEFAULT_TOURNAMENTS = [
  {
    id: "ARENA1",
    name: "Weekly Arena",
    type: "Blitz",
    registered: 48,
    maxPlayers: 128,
    status: "live",
    entryType: "free",
    entryFee: "Free",
    registeredPlayers: [],
    startTime: new Date(Date.now() - 900_000).toISOString(),
  },
  {
    id: "COIN1",
    name: "Premium Coin Arena",
    type: "Blitz",
    registered: 16,
    maxPlayers: 64,
    entryType: "coin",
    coinEntryCost: 50,
    entryFee: "50 coins",
    registeredPlayers: [],
    startTime: new Date(Date.now() + 1_800_000).toISOString(),
  },
  {
    id: "BLITZ1",
    name: "Blitz Championship",
    type: "Blitz",
    registered: 32,
    maxPlayers: 64,
    entryType: "free",
    entryFee: "Free",
    registeredPlayers: [],
    startTime: new Date(Date.now() + 3_600_000).toISOString(),
  },
];

export function getTournamentEntryType(tournament) {
  if (tournament?.entryType === "coin" || tournament?.entryType === "free") {
    return tournament.entryType;
  }
  const fee = String(tournament?.entryFee || "").trim().toLowerCase();
  if (!fee || fee === "free" || fee === "0" || fee === "ranked") return "free";
  if (fee.includes("coin")) return "coin";
  return "free";
}

export function getCoinEntryCost(tournament) {
  if (typeof tournament?.coinEntryCost === "number" && tournament.coinEntryCost > 0) {
    return tournament.coinEntryCost;
  }
  const match = String(tournament?.entryFee || "").match(/(\d+)\s*coins?/i);
  return match ? Number(match[1]) : 0;
}

export function buildTournamentEntryFee(entryType, coinCost) {
  if (entryType === "coin" && coinCost > 0) return `${coinCost} coins`;
  return "Free";
}

export function canCreateTournamentForPlayer(player) {
  if (!player) return false;
  return isPremiumActive(player) || player.role === "organizer";
}

export function canJoinTournamentForPlayer(player, tournament) {
  if (!player) {
    return { ok: false, error: "auth_required", message: "Sign in to join tournaments." };
  }

  const entryType = getTournamentEntryType(tournament);
  if (entryType === "free") {
    return { ok: true, entryType, coinCost: 0 };
  }

  const isOrganizer = player.role === "organizer";
  if (!isPremiumActive(player) && !isOrganizer) {
    return {
      ok: false,
      error: "premium_required",
      feature: "tournaments_premium",
      message: "Free accounts can only join free (no-coin) tournaments. Upgrade to Premium for coin events.",
    };
  }

  const coinCost = getCoinEntryCost(tournament);
  if (coinCost > 0 && (player.coinBalance || 0) < coinCost) {
    return {
      ok: false,
      error: "insufficient_coins",
      coinCost,
      have: player.coinBalance || 0,
      message: `You need ${coinCost} coins to join this tournament.`,
    };
  }

  return { ok: true, entryType, coinCost };
}

function normalizeRegisteredPlayers(tournament) {
  return Array.isArray(tournament.registeredPlayers) ? tournament.registeredPlayers : [];
}

export function createTournamentForPlayer(player, draft, tournaments) {
  if (!canCreateTournamentForPlayer(player)) {
    return {
      ok: false,
      error: "premium_required",
      feature: "tournaments_premium",
      message: "Upgrade to Premium to create tournaments.",
    };
  }

  const name = String(draft?.name || "").trim();
  if (!name) {
    return { ok: false, error: "name_required", message: "Tournament name is required." };
  }

  const entryType = draft?.entryType === "coin" ? "coin" : "free";
  const coinCost = entryType === "coin" ? resolveCoinStake(draft?.coinEntryCost) : 0;
  if (entryType === "coin" && coinCost < MIN_COIN_STAKE) {
    return {
      ok: false,
      error: "min_coin_entry",
      message: `Coin tournament entry must be at least ${MIN_COIN_STAKE} coins.`,
    };
  }
  const maxPlayers = Math.min(512, Math.max(2, Math.floor(Number(draft?.maxPlayers) || 32)));
  const allowedTypes = new Set(["Bullet", "Blitz", "Rapid", "Classical"]);
  const type = allowedTypes.has(draft?.type) ? draft.type : "Blitz";

  let startTime = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
  if (draft?.startTime) {
    const parsed = new Date(draft.startTime);
    if (!Number.isNaN(parsed.getTime())) startTime = parsed.toISOString();
  }

  const tournament = {
    id: `T${Date.now().toString(36).toUpperCase()}`,
    name,
    image: "",
    type,
    maxPlayers,
    prize: String(draft?.prize || "TBD").trim() || "TBD",
    startTime,
    difficulty: "Open",
    category: "Open",
    status: "upcoming",
    registered: 0,
    organizer: player.username,
    topPlayers: [],
    registeredPlayers: [],
    description: String(draft?.description || "").trim(),
    pairing: "Swiss",
    rounds: 5,
    region: "Global",
    entryType,
    coinEntryCost: coinCost,
    entryFee: buildTournamentEntryFee(entryType, coinCost),
  };

  return {
    ok: true,
    tournament,
    tournaments: [tournament, ...(Array.isArray(tournaments) ? tournaments : [])],
  };
}

export function joinTournamentForPlayer(player, tournamentId, tournaments) {
  const list = Array.isArray(tournaments) ? tournaments : [];
  const tournament = list.find((entry) => entry.id === tournamentId);
  if (!tournament) {
    return { ok: false, error: "tournament_not_found", message: "Tournament not found." };
  }

  const joinCheck = canJoinTournamentForPlayer(player, tournament);
  if (!joinCheck.ok) {
    return { ok: false, ...joinCheck };
  }

  const registeredPlayers = normalizeRegisteredPlayers(tournament);
  const username = player.username;
  if (registeredPlayers.some((entry) => String(entry).toLowerCase() === username.toLowerCase())) {
    return { ok: false, error: "already_registered", message: "You are already registered for this tournament." };
  }

  const registered = Number(tournament.registered) || registeredPlayers.length;
  const maxPlayers = Number(tournament.maxPlayers) || 0;
  if (maxPlayers > 0 && registered >= maxPlayers) {
    return { ok: false, error: "tournament_full", message: "Tournament is full." };
  }

  const coinCost = joinCheck.coinCost || 0;
  let nextPlayer = player;
  if (coinCost > 0) {
    const spend = spendCoinAmountForPlayer(player, coinCost);
    if (!spend.ok) {
      return {
        ok: false,
        error: spend.error || "insufficient_coins",
        coinCost,
        have: player.coinBalance || 0,
        message: `You need ${coinCost} coins to join this tournament.`,
      };
    }
    nextPlayer = spend.player;
  }

  const updatedTournament = {
    ...tournament,
    registered: registered + 1,
    registeredPlayers: [...registeredPlayers, username],
  };

  const nextTournaments = list.map((entry) => (entry.id === tournamentId ? updatedTournament : entry));

  return {
    ok: true,
    player: nextPlayer,
    tournament: updatedTournament,
    tournaments: nextTournaments,
    coinsSpent: coinCost,
  };
}

export function seedTournamentsIfEmpty(list) {
  if (Array.isArray(list) && list.length > 0) return list;
  return DEFAULT_TOURNAMENTS.map((entry) => ({ ...entry }));
}
