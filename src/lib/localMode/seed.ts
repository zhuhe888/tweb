/*
 * Local mode (PC offline build) — main-thread seed.
 *
 * Why this works (design doc §1, anchors verified against the source):
 * - AccountController.isSignedIn (src/lib/accounts/accountController.ts:79-80)
 *   only checks `!!accountData.userId && !isForeign(data)`; isForeign only
 *   looks at `isTest`. No auth key is required to count as signed in.
 * - loadStateForAccount (src/lib/appManagers/utils/state/loadState.ts) then
 *   sets `authState = {_: 'authStateSignedIn'}`, and src/index.ts mounts the
 *   IM page instead of the auth flow.
 * - We deliberately never write `dc*_auth_key` / `dcId`: the CHANGED_AUTH
 *   step in loadState only compares fingerprints when an auth key exists,
 *   and with ApiManager.invokeApi intercepted (see localApi.ts) no real
 *   connection is ever attempted, so no key is ever needed.
 *
 * The seed writes through raw localStorage (the same physical store that
 * src/lib/sessionStorage.ts reads, including its `t_` prefix in test mode)
 * and must run before apiManagerProxy.loadAllStates() — the wiring in
 * src/index.ts calls it as the first step of the DOMContentLoaded handler.
 */

import Modes from '@config/modes';
import {
  LOCAL_CHAT_SEQ_START,
  LOCAL_COUNTERS_KEY,
  LOCAL_MODE_MARKER_KEY,
  LOCAL_SELF_USER_ID,
  LOCAL_USER_SEQ_START,
  LocalModeCounters,
  isLocalUserId
} from '@lib/localMode/constants';

const storagePrefix = Modes.test ? 't_' : '';

function readRaw(key: string): string | null {
  try {
    return localStorage.getItem(storagePrefix + key);
  } catch(err) {
    return null;
  }
}

function writeRaw(key: string, value: string) {
  try {
    localStorage.setItem(storagePrefix + key, value);
  } catch(err) {
    // * storage unavailable (private mode etc.) — the seed simply won't stick
  }
}

function readSlotUserId(): number | undefined {
  const raw = readRaw('account1');
  if(!raw) return undefined;

  try {
    const slot = JSON.parse(raw);
    return slot?.userId !== undefined ? +slot.userId : undefined;
  } catch(err) {
    return undefined;
  }
}

/**
 * True when slot 1 currently holds a local-mode account. This is the
 * main-thread judgment; the worker side (ApiManager) uses the same id-range
 * check on rootScope.myId instead — see localApi.ts.
 */
export function isLocalMode(): boolean {
  return isLocalUserId(readSlotUserId());
}

export function getLocalCounters(): LocalModeCounters {
  try {
    const parsed = JSON.parse(readRaw(LOCAL_COUNTERS_KEY) || 'null');
    if(parsed && typeof parsed.userSeq === 'number' && typeof parsed.chatSeq === 'number') {
      return parsed;
    }
  } catch(err) {}

  return {userSeq: LOCAL_USER_SEQ_START, chatSeq: LOCAL_CHAT_SEQ_START};
}

/**
 * Idempotent first-run seed. Never overwrites a slot that already holds a
 * non-local (real) account: in that case the app keeps behaving as the real
 * client and local mode stays off.
 */
export function seedLocalMode() {
  const existingUserId = readSlotUserId();
  if(existingUserId !== undefined && !isLocalUserId(existingUserId)) {
    return;
  }

  if(existingUserId === undefined) {
    // * StoredAccountSessionData: userId is kept as a string (Web A convention);
    // * firstName/isPremium are SessionUserInfo fields shown in the account menu.
    writeRaw('account1', JSON.stringify({
      userId: '' + LOCAL_SELF_USER_ID,
      firstName: '我',
      isPremium: true
    }));
  }

  if(!readRaw(LOCAL_COUNTERS_KEY)) {
    writeRaw(LOCAL_COUNTERS_KEY, JSON.stringify(getLocalCounters()));
  }

  if(!readRaw(LOCAL_MODE_MARKER_KEY)) {
    writeRaw(LOCAL_MODE_MARKER_KEY, JSON.stringify({v: 1, seededAt: Date.now()}));
  }
}

/**
 * Keep the slot's SessionUserInfo display fields (firstName / lastName /
 * isPremium) in step after the local assistant renames self or toggles
 * self premium (phase 2B). The dataset in the worker is the source of
 * truth for everything rendered inside the IM; the slot fields are what
 * the account list / account switcher reads, so the two must not drift.
 * No-op unless slot 1 currently holds the local account.
 */
export function updateLocalSeedSlot(fields: {firstName?: string, lastName?: string, isPremium?: boolean}) {
  if(!isLocalMode()) {
    return;
  }

  let slot: any;
  try {
    slot = JSON.parse(readRaw('account1') || 'null');
  } catch(err) {
    return;
  }

  if(!slot) {
    return;
  }

  if(fields.firstName !== undefined) {
    slot.firstName = fields.firstName;
  }
  if(fields.lastName !== undefined) {
    slot.lastName = fields.lastName || undefined;
  }
  if(fields.isPremium !== undefined) {
    slot.isPremium = fields.isPremium;
  }

  writeRaw('account1', JSON.stringify(slot));

  // * Verify-and-repair (phase-2B fix): the slot is read on every boot
  // * before anything renders, so a write that landed torn (quota,
  // * a racing tab, storage eviction) must not be discovered by the
  // * next boot's JSON.parse. Re-read what was just written; if it does
  // * not parse back or no longer carries the local user id, rewrite a
  // * clean minimal slot from the intended fields. Every step is
  // * guarded — this runs off the back of a profile save and must never
  // * throw into it.
  try {
    const written = JSON.parse(readRaw('account1') || 'null');
    if(!written || +written.userId !== LOCAL_SELF_USER_ID) {
      writeRaw('account1', JSON.stringify({
        userId: '' + LOCAL_SELF_USER_ID,
        firstName: slot.firstName,
        lastName: slot.lastName,
        isPremium: slot.isPremium
      }));
    }
  } catch(err) {
    try {
      writeRaw('account1', JSON.stringify({
        userId: '' + LOCAL_SELF_USER_ID,
        firstName: fields.firstName ?? slot.firstName,
        isPremium: fields.isPremium ?? slot.isPremium
      }));
    } catch(e) {}
  }
}
