/*
 * Local mode (PC offline build) — the message time picker (fix13).
 *
 * One job only: pick a moment for a message that was ALREADY SENT
 * (the bubble menu's 「更改时间」). The popup opens prefilled with
 * the message's current moment; Apply hands the chosen moment back
 * through onPick, and the data layer rewrites the stored message
 * and re-sorts its history by time.
 *
 * History: fix7 (D1) introduced this popup as the composer's clock
 * (a per-peer override stamping FUTURE messages), fix10 (C2) moved
 * that flow onto the chat's date pill, and fix10 (C3) reused the
 * popup for sent messages. fix13 deletes the future-message flow
 * entirely by the user's word — the override mode, its Clear button
 * and its registry reads/writes are gone; what remains is the
 * pick-a-moment dialog below.
 *
 * fix11 (C2/C3): the datetime input is deliberately NOT a controlled
 * Solid input. Binding value={signal} with an onInput writer made
 * segment editing impossible: while the user types into one segment
 * (month/day/hour...), the native editor reports intermediate
 * states, the signal round-trip wrote them back into input.value
 * and wiped the editor — the field read empty and Apply silently
 * did nothing. The input is uncontrolled: seeded imperatively on
 * mount and by the quick buttons, and Apply reads input.value
 * directly.
 */

import PopupElement, {createPopup, PopupContext} from '@components/popups/indexTsx';
import {onMount, useContext} from 'solid-js';
import {i18n} from '@lib/langPack';

function toInputValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export default function showLocalTimePickerPopup(options: {
  /** prefill: the message's current moment (seconds) */
  initialDate?: number,
  /** Apply hands the chosen moment (seconds) back to the caller */
  onPick: (dateSeconds: number) => void
}): void {
  function Inner() {
    const context = useContext(PopupContext);
    let input!: HTMLInputElement;

    onMount(() => {
      if(input) {
        input.value = toInputValue(
          options.initialDate ? new Date(options.initialDate * 1000) : new Date()
        );
      }
    });

    const apply = () => {
      const parsed = input?.value ? new Date(input.value) : null;
      if(!parsed || Number.isNaN(parsed.getTime())) {
        return;
      }
      options.onPick(Math.floor(parsed.getTime() / 1000));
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
