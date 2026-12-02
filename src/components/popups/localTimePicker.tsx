/*
 * Local mode (PC offline build) — the message time picker (fix7, D1).
 *
 * Opened from the clock button at the left of the chat composer (and
 * by clicking the reminder strip above the composer). Picking a date
 * and time stores the peer's message time override through the
 * localMode wrappers; from then on the data layer stamps every
 * message sent into this chat — own sends and switched ones alike —
 * with that moment instead of the current time, until the override
 * is cleared here or from the strip. "Yesterday" pre-fills the same
 * clock time one day earlier; "Now" pre-fills the current moment.
 */

import PopupElement, {createPopup, PopupContext} from '@components/popups/indexTsx';
import {createSignal, onMount, useContext} from 'solid-js';
import {i18n} from '@lib/langPack';

function toInputValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export default function showLocalTimePickerPopup(options: {
  peerId: PeerId,
  managers: any,
  onApply?: () => void
}): void {
  function Inner() {
    const context = useContext(PopupContext);
    const managers = options.managers;

    const [value, setValue] = createSignal(toInputValue(new Date()));
    const [hasOverride, setHasOverride] = createSignal(false);
    let input!: HTMLInputElement;

    onMount(async() => {
      const state = await managers.appMessagesManager.localModeGetMessageTimeOverride(options.peerId).catch(() => undefined);
      if(state?.date) {
        setHasOverride(true);
        setValue(toInputValue(new Date(state.date * 1000)));
        if(input) input.value = toInputValue(new Date(state.date * 1000));
      }
    });

    const apply = async() => {
      const parsed = input?.value ? new Date(input.value) : null;
      if(!parsed || Number.isNaN(parsed.getTime())) {
        return;
      }
      await managers.appMessagesManager.localModeSetMessageTimeOverride(options.peerId, Math.floor(parsed.getTime() / 1000)).catch(() => {});
      options.onApply?.();
      context.hide();
    };

    const clear = async() => {
      await managers.appMessagesManager.localModeSetMessageTimeOverride(options.peerId, 0).catch(() => {});
      options.onApply?.();
      context.hide();
    };

    const prefill = (date: Date) => {
      const v = toInputValue(date);
      setValue(v);
      if(input) input.value = v;
    };

    return (
      <>
        <PopupElement.Header>
          <PopupElement.CloseButton />
          <PopupElement.Title title="LocalMode.MessageTime" />
        </PopupElement.Header>
        <div class="local-time-picker">
          <input
            ref={input}
            type="datetime-local"
            class="local-time-input"
            value={value()}
            onInput={(e) => setValue(e.currentTarget.value)}
          />
          <div class="local-time-quick-row">
            <button
              class="btn-primary btn-transparent local-mode-presence"
              onClick={() => {
                const d = new Date();
                d.setDate(d.getDate() - 1);
                prefill(d);
              }}
            >{i18n('LocalMode.TimeYesterday')}</button>
            <button
              class="btn-primary btn-transparent local-mode-presence"
              onClick={() => prefill(new Date())}
            >{i18n('LocalMode.TimeNow')}</button>
          </div>
          <button class="btn-primary btn-color-primary local-mode-action" onClick={apply}>
            {i18n('LocalMode.TimeApply')}
          </button>
          {hasOverride() && (
            <button class="btn-primary btn-transparent local-mode-action" onClick={clear}>
              {i18n('LocalMode.TimeClear')}
            </button>
          )}
        </div>
      </>
    );
  }

  createPopup(() => (
    <PopupElement
      class="popup-create-contact popup-local-time-picker"
      closable={false}
      old
    >
      <Inner />
    </PopupElement>
  ));
}
