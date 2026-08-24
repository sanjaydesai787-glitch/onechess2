import { ensureCoinFields, transferCoinsBetweenPlayers } from "./coinService.js";
import { isPremiumActive } from "./billingService.js";

const MAX_FRIENDS = 50;
const MAX_PENDING_REQUESTS = 20;

export function ensureSocialFields(player) {
  const p = ensureCoinFields(player);
  return {
    ...p,
    profileFriends: Array.isArray(p.profileFriends)
      ? [...new Set(p.profileFriends.map((name) => String(name || "").trim().toLowerCase()).filter(Boolean))]
      : [],
    coinRequestsReceived: Array.isArray(p.coinRequestsReceived) ? p.coinRequestsReceived : [],
    coinRequestsSent: Array.isArray(p.coinRequestsSent) ? p.coinRequestsSent : [],
  };
}

export function hasPurchasedCoinPack(player) {
  const p = ensureSocialFields(player);
  return (p.coinLifetimePurchased || 0) > 0;
}

export function isProfileFriend(player, friendUsername) {
  const p = ensureSocialFields(player);
  const needle = String(friendUsername || "").trim().toLowerCase();
  return needle ? p.profileFriends.includes(needle) : false;
}

export function listProfileFriends(player, findPlayer) {
  const p = ensureSocialFields(player);
  return p.profileFriends.map((username) => {
    const record = findPlayer(username);
    return {
      username,
      displayName: record?.username || username,
      rating: typeof record?.rating === "number" ? record.rating : null,
      isPremium: record ? isPremiumActive(record) : false,
    };
  });
}

export function addProfileFriend(player, friendUsername, findPlayer) {
  const p = ensureSocialFields(player);
  const friend = findPlayer(friendUsername);
  if (!friend) {
    return { ok: false, error: "friend_not_found", message: "That player was not found." };
  }
  const username = friend.username.toLowerCase();
  if (username === p.username.toLowerCase()) {
    return { ok: false, error: "self_friend", message: "You cannot add yourself as a friend." };
  }
  if (p.profileFriends.includes(username)) {
    return { ok: false, error: "already_friend", message: "That player is already in your friends list." };
  }
  if (p.profileFriends.length >= MAX_FRIENDS) {
    return { ok: false, error: "friends_limit", message: `You can add up to ${MAX_FRIENDS} friends.` };
  }
  return {
    ok: true,
    player: {
      ...p,
      profileFriends: [...p.profileFriends, username],
    },
    friend: {
      username: friend.username,
      rating: typeof friend.rating === "number" ? friend.rating : null,
      isPremium: isPremiumActive(friend),
    },
  };
}

export function removeProfileFriend(player, friendUsername) {
  const p = ensureSocialFields(player);
  const username = String(friendUsername || "").trim().toLowerCase();
  if (!username || !p.profileFriends.includes(username)) {
    return { ok: false, error: "friend_not_found", message: "That friend is not in your list." };
  }
  return {
    ok: true,
    player: {
      ...p,
      profileFriends: p.profileFriends.filter((entry) => entry !== username),
    },
  };
}

function createRequestId() {
  return `cr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function pendingReceivedCount(player) {
  return ensureSocialFields(player).coinRequestsReceived.filter((entry) => entry.status === "pending").length;
}

function pendingSentCount(player) {
  return ensureSocialFields(player).coinRequestsSent.filter((entry) => entry.status === "pending").length;
}

export function createCoinRequest(requester, toUsername, amount, findPlayer) {
  const from = ensureSocialFields(requester);
  const to = findPlayer(toUsername);
  const transferAmount = Math.floor(Number(amount) || 0);

  if (!hasPurchasedCoinPack(from)) {
    return {
      ok: false,
      error: "pack_required",
      message: "Buy a coin pack first to request coins from friends.",
    };
  }

  if (transferAmount < 1) {
    return { ok: false, error: "invalid_amount", message: "Enter at least 1 coin to request." };
  }

  if (!to) {
    return { ok: false, error: "friend_not_found", message: "That player was not found." };
  }

  if (!isProfileFriend(from, to.username)) {
    return {
      ok: false,
      error: "not_profile_friend",
      message: "Add this player to your profile friends before requesting coins.",
    };
  }

  if (pendingSentCount(from) >= MAX_PENDING_REQUESTS) {
    return {
      ok: false,
      error: "request_limit",
      message: "You have too many pending coin requests. Wait for responses first.",
    };
  }

  const duplicate = from.coinRequestsSent.some(
    (entry) => entry.status === "pending" && entry.toUsername === to.username.toLowerCase(),
  );
  if (duplicate) {
    return {
      ok: false,
      error: "duplicate_request",
      message: "You already have a pending request to this friend.",
    };
  }

  const request = {
    id: createRequestId(),
    fromUsername: from.username,
    toUsername: to.username,
    amount: transferAmount,
    status: "pending",
    createdAt: Date.now(),
  };

  const nextRequester = {
    ...from,
    coinRequestsSent: [request, ...from.coinRequestsSent].slice(0, MAX_PENDING_REQUESTS * 2),
  };

  const recipient = ensureSocialFields(to);
  const nextRecipient = {
    ...recipient,
    coinRequestsReceived: [request, ...recipient.coinRequestsReceived].slice(0, MAX_PENDING_REQUESTS * 2),
  };

  return {
    ok: true,
    request,
    requester: nextRequester,
    recipient: nextRecipient,
  };
}

export function listCoinRequests(player) {
  const p = ensureSocialFields(player);
  return {
    incoming: p.coinRequestsReceived.filter((entry) => entry.status === "pending"),
    outgoing: p.coinRequestsSent.filter((entry) => entry.status === "pending"),
  };
}

function syncRequestStatus(player, requestId, status) {
  const p = ensureSocialFields(player);
  return {
    ...p,
    coinRequestsReceived: p.coinRequestsReceived.map((entry) =>
      entry.id === requestId ? { ...entry, status } : entry,
    ),
    coinRequestsSent: p.coinRequestsSent.map((entry) =>
      entry.id === requestId ? { ...entry, status } : entry,
    ),
  };
}

export function acceptCoinRequest(recipient, requestId, findPlayer) {
  const to = ensureSocialFields(recipient);
  const request = to.coinRequestsReceived.find((entry) => entry.id === requestId && entry.status === "pending");
  if (!request) {
    return { ok: false, error: "request_not_found", message: "That coin request was not found." };
  }

  if (!hasPurchasedCoinPack(to)) {
    return {
      ok: false,
      error: "pack_required",
      message: "Buy a coin pack first to send coins to friends.",
    };
  }

  const requester = findPlayer(request.fromUsername);
  if (!requester) {
    return { ok: false, error: "requester_not_found", message: "The requesting player was not found." };
  }

  if (!isProfileFriend(to, requester.username)) {
    return {
      ok: false,
      error: "not_profile_friend",
      message: "Add this player to your profile friends before sending coins.",
    };
  }

  const transfer = transferCoinsBetweenPlayers(to, requester, request.amount);
  if (!transfer.ok) {
    return transfer;
  }

  const updatedRequester = syncRequestStatus(transfer.recipient, requestId, "accepted");
  const updatedRecipient = syncRequestStatus(transfer.sender, requestId, "accepted");

  return {
    ok: true,
    amount: transfer.amount,
    request,
    requester: updatedRequester,
    recipient: updatedRecipient,
    senderWallet: transfer.sender,
  };
}

export function declineCoinRequest(recipient, requestId, findPlayer) {
  const to = ensureSocialFields(recipient);
  const request = to.coinRequestsReceived.find((entry) => entry.id === requestId && entry.status === "pending");
  if (!request) {
    return { ok: false, error: "request_not_found", message: "That coin request was not found." };
  }

  const requester = findPlayer(request.fromUsername);
  const nextRecipient = syncRequestStatus(to, requestId, "declined");
  const nextRequester = requester ? syncRequestStatus(requester, requestId, "declined") : null;

  return {
    ok: true,
    request,
    recipient: nextRecipient,
    requester: nextRequester,
  };
}

export function sendCoinsToProfileFriend(sender, recipient, amount, findPlayer) {
  const from = ensureSocialFields(sender);
  if (!hasPurchasedCoinPack(from)) {
    return {
      ok: false,
      error: "pack_required",
      message: "Buy a coin pack first to send coins to friends.",
    };
  }

  const to = findPlayer(recipient?.username || recipient);
  if (!to) {
    return { ok: false, error: "recipient_not_found", message: "That player was not found." };
  }

  if (!isProfileFriend(from, to.username)) {
    return {
      ok: false,
      error: "not_profile_friend",
      message: "Add this player to your profile friends before sending coins.",
    };
  }

  return transferCoinsBetweenPlayers(from, to, amount);
}
