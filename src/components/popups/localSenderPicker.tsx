/*
 * Local mode (PC offline build) — the group sender picker (phase 3).
 *
 * Opened from the chat topbar's "Switch Sender" menu item in a group,
 * and by clicking the sender reminder plate. Lists the group's members
 * (avatar + name) with "Myself" on top; picking one stores the per-group
 * sender switch through the localMode wrappers, after which everything
 * sent from the ordinary composer (text / photo / file / voice) lands
 * as that member. Picking "Myself" clears the switch for this group.
 */

import PopupElement, {createPopup, PopupContext} from '@components/popups/indexTsx';
import {createSignal, For, onMount, Show, untrack, useContext} from 'solid-js';
import {avatarNew} from '@components/avatarNew';
import {i18n} from '@lib/langPack';
import rootScope from '@lib/rootScope';
import {LOCAL_SELF_USER_ID} from '@lib/localMode/constants';

export default function showLocalSenderPickerPopup(options: {
  peerId: PeerId,
  managers: any,
  onPick?: () => void
}): void {
  function Inner() {
    const context = useContext(PopupContext);
    const middleware = untrack(() => context.middlewareHelper).get();
    const managers = options.managers;

    const [members, setMembers] = createSignal<MTUser[]>([]);
    const [current, setCurrent] = createSignal(0);
    const [selfName, setSelfName] = createSignal('');

    onMount(async() => {
      const [users, state, self] = await Promise.all([
        managers.appMessagesManager.localModeGetGroupMembers(options.peerId).catch(() => [] as MTUser[]),
        managers.appMessagesManager.localModeGetSenderSwitch(options.peerId).catch(() => undefined),
        managers.appUsersManager.getSelf().catch(() => undefined)
      ]);
      if(!middleware()) return;
      setMembers(users || []);
      setCurrent(state?.from_id || 0);
      if(self) {
        setSelfName([self.first_name, self.last_name].filter(Boolean).join(' '));
      }
    });

    const pick = async(userId: number) => {
      await managers.appMessagesManager.localModeSetSenderSwitch(options.peerId, userId).catch(() => {});
      options.onPick?.();
      context.hide();
    };

    const memberRow = (userId: number, label: any, isSelf: boolean) => {
      const avatar = avatarNew({
        middleware,
        size: 42,
        peerId: isSelf ? rootScope.myId : userId.toPeerId()
      });
      return (
        <div
          class="local-sender-row"
          onClick={() => pick(isSelf ? 0 : userId)}
        >
          {avatar.node}
          <span class="local-sender-row-name">{label}</span>
          <Show when={current() === (isSelf ? 0 : userId)}>
            <span class="local-sender-row-check">✓</span>
          </Show>
        </div>
      );
    };

    return (
      <>
        <PopupElement.Header>
          <PopupElement.CloseButton />
          <PopupElement.Title title="LocalMode.SwitchSender" />
        </PopupElement.Header>
        <div class="local-sender-list">
          {memberRow(LOCAL_SELF_USER_ID, (
            <>
              {i18n('LocalMode.Myself')}
              <Show when={selfName()}>{` (${selfName()})`}</Show>
            </>
          ), true)}
          <For each={members().filter((user) => +user.id !== LOCAL_SELF_USER_ID)}>
            {(user) => memberRow(
              +user.id,
              [user.first_name, user.last_name].filter(Boolean).join(' '),
              false
            )}
          </For>
        </div>
      </>
    );
  }

  createPopup(() => (
    <PopupElement
      class="popup-create-contact popup-local-sender-picker"
      closable={false}
      old
    >
      <Inner />
    </PopupElement>
  ));
}
