/*
 * Local mode (PC offline build) — shared constants.
 *
 * ID segments: local ids live inside [LOCAL_ID_BASE, LOCAL_ID_BASE + LOCAL_ID_RANGE),
 * split into three sub-segments so an id alone always says what it belongs to:
 * - users: [LOCAL_ID_BASE, LOCAL_CHAT_ID_BASE) — peerId = +id (positive)
 * - chats: [LOCAL_CHAT_ID_BASE, LOCAL_FILE_ID_BASE) — peerId = -id (negative)
 * - files: [LOCAL_FILE_ID_BASE, LOCAL_ID_BASE + LOCAL_ID_RANGE) — photo_id space
 *
 * Real Telegram ids are currently <= ~8.6e9 for users and <= ~3e9 for
 * chats/channels, and system ids (777000 etc.) are far below these segments,
 * so nothing real can collide with a local id. JS numbers are safe integers
 * up to 2^53 (~9.007e15); 9e12 + 1e12 stays well inside.
 *
 * PeerId convention (checked against src/helpers/peerIdPolyfill.ts,
 * src/lib/appManagers/utils/peers/isUser.ts and getPeerId.ts, and
 * appPeersManager.getOutputPeer): a user's peerId is the user id itself
 * (positive, isUser() is just `+peerId >= 0`); ANY chat — basic group or
 * channel — has peerId = -chatId, the two kinds are told apart only by the
 * Chat object's `_` ('chat' vs 'channel'), NOT by a -100... prefix (that is
 * the tdesktop/tdlib marked-id convention; tweb does not use it). So local
 * chat ids only have to avoid real chat/channel ids and local user ids,
 * which the sub-segment split above guarantees structurally. This closes
 * risk R2 from the design doc.
 */

export const LOCAL_ID_BASE = 9_000_000_000_000;
export const LOCAL_ID_RANGE = 1_000_000_000_000;

/** Start of the local chat/channel id sub-segment (second half of the range). */
export const LOCAL_CHAT_ID_BASE = LOCAL_ID_BASE + LOCAL_ID_RANGE / 2;
/** Start of the local file id sub-segment (last quarter of the range). */
export const LOCAL_FILE_ID_BASE = LOCAL_ID_BASE + (LOCAL_ID_RANGE * 3) / 4;

/** The seeded self account. First local user; counters for created users start later. */
export const LOCAL_SELF_USER_ID = LOCAL_ID_BASE + 1;

/** First sequence handed out to user-created local contacts (seed counters start here). */
export const LOCAL_USER_SEQ_START = 1000;
/** First sequence handed out to user-created local chats (chatId = LOCAL_CHAT_ID_BASE + seq). */
export const LOCAL_CHAT_SEQ_START = 1;
/** First sequence handed out to local files (fileId = LOCAL_FILE_ID_BASE + seq). */
export const LOCAL_FILE_SEQ_START = 1;

/** localStorage key (raw, unprefixed name) marking that the local-mode seed ran. */
export const LOCAL_MODE_MARKER_KEY = 'localmode';
/** localStorage key (raw, unprefixed name) holding the local id counters. */
export const LOCAL_COUNTERS_KEY = 'localmode_counters';

export type LocalModeCounters = {
  userSeq: number,
  chatSeq: number
};

export function isLocalUserId(id: number | string | undefined | null): boolean {
  const n = +(id as any);
  return Number.isFinite(n) && n >= LOCAL_ID_BASE && n < LOCAL_CHAT_ID_BASE;
}

export function isLocalChatId(id: number | string | undefined | null): boolean {
  const n = +(id as any);
  return Number.isFinite(n) && n >= LOCAL_CHAT_ID_BASE && n < LOCAL_FILE_ID_BASE;
}

export function isLocalFileId(id: number | string | undefined | null): boolean {
  const n = +(id as any);
  return Number.isFinite(n) && n >= LOCAL_FILE_ID_BASE && n < LOCAL_ID_BASE + LOCAL_ID_RANGE;
}

/** PeerId-space check: positive peerIds are user ids, negative ones are -chatId. */
export function isLocalPeerId(peerId: number | string | undefined | null): boolean {
  const n = +(peerId as any);
  if(!Number.isFinite(n) || !n) return false;
  return n > 0 ? isLocalUserId(n) : isLocalChatId(-n);
}
