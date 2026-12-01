/*
 * Local mode (PC offline build) — shared constants.
 *
 * ID segment: local user ids live in [LOCAL_ID_BASE, LOCAL_ID_BASE + LOCAL_ID_RANGE).
 * Real Telegram user ids are currently <= ~8.6e9, and system ids (777000 etc.)
 * are far below this segment, so nothing real can collide with a local id.
 * JS numbers are safe integers up to 2^53 (~9.007e15); 9e12 + 1e12 stays well inside.
 *
 * PeerId convention (checked against src/helpers/peerIdPolyfill.ts and
 * src/lib/appManagers/utils/peers/isUser.ts): a user's peerId is the user id
 * itself (positive); chats use negative peerIds. Chat/channel local id
 * segments are NOT defined yet — see risk R2 in the design doc, they must be
 * fixed only after the channel peerId encoding (-100... prefix) is accounted
 * for. Phase 1 only seeds users.
 */

export const LOCAL_ID_BASE = 9_000_000_000_000;
export const LOCAL_ID_RANGE = 1_000_000_000_000;

/** The seeded self account. First local user; counters for created users start later. */
export const LOCAL_SELF_USER_ID = LOCAL_ID_BASE + 1;

/** First sequence handed out to user-created local contacts (seed counters start here). */
export const LOCAL_USER_SEQ_START = 1000;
/** First sequence handed out to user-created local chats (segment TBD, see header). */
export const LOCAL_CHAT_SEQ_START = 1;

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
  return Number.isFinite(n) && n >= LOCAL_ID_BASE && n < LOCAL_ID_BASE + LOCAL_ID_RANGE;
}
