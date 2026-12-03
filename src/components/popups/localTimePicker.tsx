/*
 * Local mode (PC offline build) — the message time picker (fix7, D1).
 *
 * fix10 (C1/C2): the composer's clock button and reminder strip are
 * gone; the picker now opens from the chat's date pill (the day
 * separator) — prefilled with the pill's date, or with the stored
 * override when one is active. Picking a date and time stores the
 * peer's message time override through the localMode wrappers; from
 * then on the data layer stamps every message sent into this chat —
 * own sends and switched ones alike — with that moment instead of
 * the current time, until the override is cleared here (the Clear
 * button is the back-to-real-time exit). "Yesterday" pre-fills the
 * same clock time one day earlier; "Now" pre-fills the current
 * moment.
 *
 * fix10 (C3): with `onPick` the same popup serves the bubble menu's
 * 「更改准确时间」 — prefilled with the message's current moment, and
 * Apply hands the chosen moment to the caller instead of touching
 * any override.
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
  onApply?: () => void,
  /** fix10 (C2): prefill when no override is stored — the date of
   * the pill that opened the picker */
  initialDate?: number,
  /** fix10 (C3): pick-a-moment mode (the bubble menu's
   * 「更改准确时间」) — Apply hands the chosen moment back instead of
   * touching the peer's send-time override, and there is no Clear */
  onPick?: (dateSeconds: number) => void
}): void {
  function Inner() {
    const context = useContext(PopupContext);
    const managers = options.managers;

    // * fix11 (C2/C3): the datetime input is deliberately NOT a
    // * controlled Solid input anymore. Binding value={signal} with
    // * an onInput writer made segment editing impossible: while the
    // * user types into one segment (month/day/hour...), the native
    // * editor reports intermediate states, the signal round-trip
    // * wrote them back into input.value and wiped the editor —
    // * the field read empty, Apply silently did nothing, and
    // * neither the date (pill flow) nor the hour (bubble-menu
    // * flow) could ever be changed by typing. The input is now
    // * uncontrolled: seeded imperatively here and by the quick
    // * buttons, and Apply reads input.value directly (as it
    // * always did).
    const [hasOverride, setHasOverride] = createSignal(false);
    let input!: HTMLInputElement;

    onMount(async() => {
      if(input) {
        input.value = toInputValue(
          options.initialDate ? new Date(options.initialDate * 1000) : new Date()
        );
      }
      if(options.onPick) {
        return;
      }
      const state = await managers.appMessagesManager.localModeGetMessageTimeOverride(options.peerId).catch(() => undefined);
      if(state?.date) {
        setHasOverride(true);
        if(input) input.value = toInputValue(new Date(state.date * 1000));
      }
    });

    const apply = async() => {
      const parsed = input?.value ? new Date(input.value) : null;
      if(!parsed || Number.isNaN(parsed.getTime())) {
        return;
      }
      const seconds = Math.floor(parsed.getTime() / 1000);
      if(options.onPick) {
        options.onPick(seconds);
        context.hide();
        return;
      }
      await managers.appMessagesManager.localModeSetMessageTimeOverride(options.peerId, seconds).catch(() => {});
      options.onApply?.();
      context.hide();
    };

    const clear = async() => {
      await managers.appMessagesManager.localModeSetMessageTimeOverride(options.peerId, 0).catch(() => {});
      options.onApply?.();
      context.hide();
    };

    const prefill = (date: Date) => {
      if(input) input.value = toInputValue(date);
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
