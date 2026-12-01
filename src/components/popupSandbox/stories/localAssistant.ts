/*
 * The local assistant popup (local mode, PC offline build). It is fully
 * functional only on a local account — its sections call the localMode.*
 * manager wrappers, which the sandbox managers do not answer, so in the
 * sandbox it renders its layout with the reply section in its "no chat
 * open" state and the profile fields empty. That is the honest preview:
 * the real data path needs the local dataset, not fixtures.
 */

import {defineStories} from '../registry';

defineStories('Local mode', [
  {
    id: 'localAssistant',
    title: 'Local assistant',
    open: async(ctx) => {
      const {default: showLocalAssistantPopup} = await import('@components/popups/localAssistant');
      showLocalAssistantPopup();
    }
  }
]);
