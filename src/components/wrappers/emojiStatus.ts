import {IS_WEBM_SUPPORTED} from '@environment/videoSupport';
import {rgbIntToHex} from '@helpers/color';
import safePlay from '@helpers/dom/safePlay';
import {MediaSize} from '@helpers/mediaSize';
import mediaSizes from '@helpers/mediaSizes';
import {EmojiStatus, Document} from '@layer';
import lottieLoader from '@lib/lottie/lottieLoader';
import rootScope from '@lib/rootScope';
import {Sparkles} from '@components/sparkles';
import wrapSticker from '@components/wrappers/sticker';
import markTextColorEmoji from '@components/wrappers/markTextColorEmoji';

const RENDER_SPARKLES = false; // performance issues

// * a load our own middleware cancelled is not a failure - it is the same "nothing to render
// * anymore" that the middleware guards below return on. Anything else still surfaces.
const ignoreCancelled = (err: ApiError) => {
  if(err?.type !== 'MIDDLEWARE') throw err;
};

// * Local mode (fix12): when ANY peer's emoji status changes while
// * a chat is open, the status icons already on screen can freeze
// * on one frame forever - the changed peer's own titles re-render
// * in place with the new icon and stay paused, and even OTHER
// * peers' bubble name tags stop (reproduced both ways). Synced
// * (custom emoji) lottie players are shared per document and keep
// * the ONE animation-intersector registration of whichever
// * container created them first; when that registration's element
// * is not the one on screen, nothing ever tells the player to play
// * again, and no scroll or visibility change revives it (only a
// * fresh render does). So after a status wrap lands, sweep every
// * status icon in the document and start the ones still paused -
// * a no-op for the healthy ones, which the intersector already
// * has playing.
const kickStatusAnimation = (middleware: () => boolean) => {
  [350, 1200].forEach((delay) => {
    setTimeout(() => {
      if(!middleware()) {
        return;
      }

      // * webm status icons are plain <video> elements, one per
      // * container — start any that sit paused in the document
      document.querySelectorAll<HTMLElement>('.emoji-status').forEach((el) => {
        const video = el.querySelector('video');
        if(video?.paused) {
          safePlay(video);
        }
      });
      // * lottie status icons are shared synced players whose
      // * containers cannot be mapped back from the DOM reliably
      // * (a player's element list holds the container that
      // * created it, not every bubble showing it) — the loader
      // * resumes the paused ones directly
      lottieLoader.playPausedStatusPlayers();
    }, delay);
  });
};

export default async function wrapEmojiStatus({
  wrapOptions,
  emojiStatus,
  size = mediaSizes.active.emojiStatus
}: {
  wrapOptions: WrapSomethingOptions,
  emojiStatus: EmojiStatus.emojiStatus | EmojiStatus.emojiStatusCollectible,
  size?: MediaSize
}) {
  const {middleware, animationGroup, textColor} = wrapOptions;
  const container = document.createElement('span');
  container.classList.add('emoji-status');
  const result = await rootScope.managers.acknowledged.appEmojiManager.getCustomEmojiDocument(emojiStatus.document_id);
  const wrap = async(doc: Document.document) => {
    if(!middleware()) return;
    const loadPromises: Promise<any>[] = [];

    markTextColorEmoji(container, doc);

    const {render} = await wrapSticker({
      doc,
      div: container,
      width: size.width,
      height: size.height,
      // * Local mode (fix11, D): upstream passes loop: 2 — a status
      // * icon plays twice and then rests on its last frame. For
      // * video (webm) documents the counted replay is unreliable
      // * (it is gated on the element's autoplay flag surviving the
      // * animation group), so an imported webm status froze after a
      // * single play. The local build loops status icons
      // * continuously, as the user expects of a status icon.
      loop: true,
      play: true,
      group: animationGroup || 'EMOJI-STATUS',
      loadPromises,
      middleware,
      static: doc.mime_type === 'video/webm' && !IS_WEBM_SUPPORTED,
      textColor: textColor || 'primary-color'
      // group: 'none'
    });

    // * wrapSticker starts the load itself and only offers it through `render`. With no
    // * lazyLoadQueue to own it - a queue ignores a cancelled load for us - nothing else here
    // * holds that promise, so a middleware dying mid-load would leave it unhandled.
    render?.then(() => {
      kickStatusAnimation(middleware);
    }).catch(ignoreCancelled);

    if(!middleware()) return;
    // * an already downloaded static custom emoji puts that same load into loadPromises, so
    // * the cancellation reaches this await too, and out through a `wrap` nobody catches
    await Promise.all(loadPromises).catch(ignoreCancelled);
  };

  if(emojiStatus._ === 'emojiStatusCollectible' && RENDER_SPARKLES) {
    container.appendChild(Sparkles({
      mode: 'button',
      isDiv: true,
      containerSize: size
    }));
    container.style.setProperty('--sparkles-color', rgbIntToHex(emojiStatus.center_color));
  }

  if(!middleware()) {
    return container;
  }

  const p = result.result.then(wrap);
  if(result.cached) {
    await p;
  }

  return container;
}
