/*
 * Local mode (PC offline build) — construction of the fake self user.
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
 */

import type {User, UserFull, UsersUserFull} from '@layer';
import tsNow from '@helpers/tsNow';
import {LOCAL_SELF_USER_ID} from '@lib/localMode/constants';

export function buildSelfUser(): User.user {
  return {
    _: 'user',
    pFlags: {
      self: true,
      premium: true
    },
    id: LOCAL_SELF_USER_ID,
    first_name: '我',
    // * far-future online status; saveUserStatus() only shifts it by the
    // * server time offset, which is 0 in local mode
    status: {
      _: 'userStatusOnline',
      expires: tsNow(true) + 365 * 86400
    }
  };
}

export function buildUserFull(user: User.user): UserFull.userFull {
  return {
    _: 'userFull',
    pFlags: {},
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
