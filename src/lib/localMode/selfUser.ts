/*
 * Local mode (PC offline build) — construction of the fake TL peer objects.
 *
 * Field basis: src/layer.d.ts (MTProto layer 233), checked field by field:
 * - User.user: only `_`, `pFlags` and `id` are non-optional in the type;
 *   everything else (access_hash, username, photo, ...) is optional and is
 *   omitted on purpose — saveApiUser (appUsersManager.ts) fills derived
 *   fields (sortName) itself and deletes an empty photo.
 * - Premium lives in `pFlags.premium` (NOT a flat field) — design doc §5.1;
 *   `pFlags.self` marks the account's own user.
 * - UserFull.userFull: non-optional fields are `_`, `pFlags`, `id`,
 *   `settings` (PeerSettings), `notify_settings` (PeerNotifySettings) and
 *   `common_chats_count`; PeerSettings itself requires `_` + `pFlags`,
 *   PeerNotifySettings only `_`.
 * - Chat.chat: non-optional fields are `_`, `pFlags`, `id`, `title`,
 *   `photo` (ChatPhoto — chatPhotoEmpty when there is none),
 *   `participants_count`, `date` and `version`.
 * - Photos (design doc §4.2): userProfilePhoto / chatPhoto carry the local
 *   file id as `photo_id` and `dc_id: 2`; the bytes live in the localDb
 *   files store and are served by the upload.getFile handler in localApi.ts.
 */

import type {Chat, User, UserFull, UsersUserFull} from '@layer';
import tsNow from '@helpers/tsNow';
import {LOCAL_SELF_USER_ID} from '@lib/localMode/constants';

function farFutureOnlineStatus(): User.user['status'] {
  // * far-future online status; saveUserStatus() only shifts it by the
  // * server time offset, which is 0 in local mode
  return {
    _: 'userStatusOnline',
    expires: tsNow(true) + 365 * 86400
  };
}

export type LocalUserStatusKind = 'online' | 'offline' | 'recently' | 'justNow' | 'minutesAgo' | 'hoursAgo' | 'longAgo';

/** Phase 3: the three presence states the local assistant can put on a
 * contact. 'offline' carries a was_online a minute in the past so the
 * subtitle reads "last seen recently"-style times honestly; 'recently'
 * is Telegram's own coarse bucket (userStatusRecently), which is what
 * the client renders for "was online recently".
 *
 * fix7 (D3): four more tiers for the contact form's presence row,
 * mapped onto the same userStatus family the way
 * getUserStatusString() reads them — 'justNow' is an offline status
 * whose was_online is seconds in the past (<60s renders "just now"),
 * 'minutesAgo'/'hoursAgo' shift was_online by the given amount
 * (rendered "last seen N minutes/hours ago"), and 'longAgo' is
 * userStatusEmpty, which falls into the reader's default branch
 * ("last seen a long time ago"). was_online is an absolute timestamp,
 * so the relative tiers drift with real time exactly like they do
 * for real accounts. */
export function buildUserStatus(kind: LocalUserStatusKind, amount?: number): User.user['status'] {
  switch(kind) {
    case 'online':
      return farFutureOnlineStatus();
    case 'offline':
      return {
        _: 'userStatusOffline',
        was_online: tsNow(true) - 3600
      };
    case 'recently':
      return {
        _: 'userStatusRecently'
      };
    case 'justNow':
      return {
        _: 'userStatusOffline',
        was_online: tsNow(true) - 30
      };
    case 'minutesAgo':
      return {
        _: 'userStatusOffline',
        was_online: tsNow(true) - Math.max(1, Math.floor(amount || 1)) * 60
      };
    case 'hoursAgo':
      return {
        _: 'userStatusOffline',
        was_online: tsNow(true) - Math.max(1, Math.floor(amount || 1)) * 3600
      };
    case 'longAgo':
      return {
        _: 'userStatusEmpty'
      };
  }
}

export function buildSelfUser(): User.user {
  return {
    _: 'user',
    pFlags: {
      self: true,
      premium: true
    },
    id: LOCAL_SELF_USER_ID,
    first_name: '我',
    status: farFutureOnlineStatus()
  };
}

export function buildUserFull(user: User.user): UserFull.userFull {
  return {
    _: 'userFull',
    // * phase 3: local users are always reachable by (simulated) call —
    // * these two flags are what the topbar's Call / Video Call menu
    // * items verify against (verifyCallButton), so setting them here is
    // * what makes the native call entries appear for local contacts.
    pFlags: {
      phone_calls_available: true,
      video_calls_available: true
    },
    id: user.id,
    settings: {
      _: 'peerSettings',
      pFlags: {}
    },
    notify_settings: {
      _: 'peerNotifySettings'
    },
    common_chats_count: 0
  };
}

export function buildSelfUsersUserFull(): UsersUserFull.usersUserFull {
  const self = buildSelfUser();
  return {
    _: 'users.userFull',
    full_user: buildUserFull(self),
    users: [self],
    chats: []
  };
}

export type LocalUserOptions = {
  id: number,
  firstName: string,
  lastName?: string,
  phone?: string,
  username?: string,
  premium?: boolean,
  photoFileId?: number,
  statusKind?: LocalUserStatusKind,
  statusAmount?: number,
  emojiStatusDocumentId?: number
};

/** A user-created local contact. `photoFileId` points into the localDb
 * files store (see localApi.putLocalFile); premium is a per-user flag —
 * design doc §5: the star renders from pFlags.premium alone. */
export function buildLocalUser(options: LocalUserOptions): User.user {
  const user: User.user = {
    _: 'user',
    pFlags: options.premium ? {premium: true} : {},
    id: options.id,
    first_name: options.firstName,
    status: buildUserStatus(options.statusKind || 'online', options.statusAmount)
  };

  if(options.lastName) {
    user.last_name = options.lastName;
  }

  // * fix7 (D2): the contact's username — a plain `username` field is
  // * all the upstream readers consult (getPeerActiveUsernames falls
  // * back to it when there is no collectible `usernames` list), and
  // * it is what the composer's mention picker inserts as @username
  if(options.username) {
    user.username = options.username;
  }

  if(options.phone) {
    user.phone = options.phone;
  }

  if(options.photoFileId !== undefined) {
    user.photo = {
      _: 'userProfilePhoto',
      pFlags: {},
      photo_id: options.photoFileId,
      dc_id: 2
    };
  }

  if(options.emojiStatusDocumentId !== undefined) {
    user.emoji_status = {
      _: 'emojiStatus',
      document_id: options.emojiStatusDocumentId
    };
  }

  return user;
}

export type LocalChatOptions = {
  id: number,
  title: string,
  participantsCount: number,
  photoFileId?: number
};

/** A user-created local basic group (Chat.chat — NOT a channel; channels
 * are out of phase-2 scope, see the phase-2 report). */
export function buildLocalChat(options: LocalChatOptions): Chat.chat {
  return {
    _: 'chat',
    pFlags: {
      creator: true
    },
    id: options.id,
    title: options.title,
    photo: options.photoFileId !== undefined ? {
      _: 'chatPhoto',
      pFlags: {},
      photo_id: options.photoFileId,
      dc_id: 2
    } : {
      _: 'chatPhotoEmpty'
    },
    participants_count: options.participantsCount,
    date: tsNow(true),
    version: 1
  };
}

export type LocalChannelOptions = {
  id: number,
  title: string,
  megagroup: boolean,
  about?: string,
  photoFileId?: number
};

/** Phase 3: a user-created local channel — a broadcast channel, or a
 * supergroup when `megagroup` is set (channels.createChannel's two
 * shapes). Field basis: Chat.channel in layer.d.ts — non-optional are
 * `_`, `pFlags`, `id`, `title`, `photo`, `date`, `access_hash` is
 * optional in the type but the channel input builders read it, so it is
 * always present — and (fix4) NON-ZERO: appChatsManager.getChannelInput
 * treats a 0/missing hash as "no input possible" and returns
 * inputChannelEmpty, which silently broke every channel-scoped action
 * (delete / leave / edit / per-message delete) in twtest9. `creator` marks
 * the local user as owner, which is what unlocks posting in a broadcast
 * channel and admin actions in a supergroup in the native UI. */
/* Deterministic non-zero access hash for a local channel (fix4).
 * appChatsManager.getChannelInput refuses to build an InputChannel for a
 * chat whose access_hash is missing or 0 — it returns inputChannelEmpty
 * instead, and every channel-scoped method (deleteChannel, leaveChannel,
 * channels.deleteMessages, editTitle, editPhoto, inviteToChannel, ...)
 * then reaches the local handlers with no channel_id at all and fails.
 * The hash is derived from the id alone so stored channels created before
 * this fix can be healed on read (see resolveChat / datasetPeers in
 * localApi.ts) without a migration. */
export function channelAccessHash(id: number): number {
  return 1500000000 + (Math.abs(Math.trunc(id)) % 500000000);
}

export function buildLocalChannel(options: LocalChannelOptions): Chat.channel {
  const pFlags: Chat.channel['pFlags'] = {
    creator: true
  };
  if(options.megagroup) {
    pFlags.megagroup = true;
  } else {
    pFlags.broadcast = true;
  }

  const channel = {
    _: 'channel',
    pFlags,
    id: options.id,
    title: options.title,
    photo: options.photoFileId !== undefined ? {
      _: 'chatPhoto',
      pFlags: {},
      photo_id: options.photoFileId,
      dc_id: 2
    } : {
      _: 'chatPhotoEmpty'
    },
    date: tsNow(true),
    // * non-zero (fix4): a 0 here makes getChannelInput collapse every
    // * channel input to inputChannelEmpty — see channelAccessHash above
    access_hash: channelAccessHash(options.id) as any,
    participants_count: 1
  } as Chat.channel;

  // * channels carry a pts sequence: apiUpdatesManager.addChannelState
  // * throws "Add channel state without pts" for a channel record
  // * without one, which kept created channels out of the live dialog
  // * pipeline (fix4). saveLocalMessage bumps it per channel message.
  // * (not in the Chat.channel type — the updates manager reads it raw)
  (channel as any).pts = 1;
  return channel;
}
