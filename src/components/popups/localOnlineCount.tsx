/*
 * Local mode (PC offline build) — the group online-count setter
 * (fix7, D4).
 *
 * Opened from the chat topbar's menu ("Online Count") and prefilled
 * from the same spot the group profile editor writes: the per-chat
 * online-count override registry. The number lands in the registry
 * through the localMode wrappers; appProfileManager.getOnlines
 * short-circuits to it for local chats, so the chat header's
 * "N online" line shows the set value. 0 clears the override and the
 * computed count returns.
 */

import PopupElement, {createPopup, PopupContext} from '@components/popups/indexTsx';
import {createSignal, onMount, untrack, useContext} from 'solid-js';
import {i18n} from '@lib/langPack';

export default function showLocalOnlineCountPopup(options: {
  chatId: ChatId,
  managers: any,
  onApply?: () => void
}): void {
  function Inner() {
    const context = useContext(PopupContext);
    const middleware = untrack(() => context.middlewareHelper).get();
    const managers = options.managers;

    const [value, setValue] = createSignal('');
    let input!: HTMLInputElement;

    onMount(async() => {
      const state = await managers.appMessagesManager.localModeGetChatOnlineOverride(options.chatId).catch(() => undefined);
      if(!middleware()) return;
      if(state?.count > 0) {
        setValue(String(state.count));
        if(input) input.value = String(state.count);
      }
    });

    const apply = async() => {
      const count = Math.max(0, Math.floor(Number(input?.value) || 0));
      await managers.appMessagesManager.localModeSetChatOnlineOverride(options.chatId, count).catch(() => {});
      options.onApply?.();
      context.hide();
    };

    return (
      <>
        <PopupElement.Header>
          <PopupElement.CloseButton />
          <PopupElement.Title title="LocalMode.SetOnlineCount" />
        </PopupElement.Header>
        <div class="local-time-picker">
          <input
            ref={input}
            type="number"
            min="0"
            class="local-time-input"
            value={value()}
            onInput={(e) => setValue(e.currentTarget.value)}
          />
          <button class="btn-primary btn-color-primary local-mode-action" onClick={apply}>
            {i18n('LocalMode.OnlineApply')}
          </button>
        </div>
      </>
    );
  }

  createPopup(() => (
    <PopupElement
      class="popup-create-contact popup-local-online-count"
      closable={false}
      old
    >
      <Inner />
    </PopupElement>
  ));
}
