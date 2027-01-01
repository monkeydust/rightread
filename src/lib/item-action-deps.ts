/**
 * The app's own network and outbox, in the shape `lib/item-actions.ts` asks
 * for. Kept apart from it so the rules there stay testable without a browser.
 */

import { isOnline, netFetch, isNetworkError } from "@/lib/connectivity";
import { enqueue } from "@/lib/outbox";
import type { ActionDeps } from "@/lib/item-actions";

export const actionDeps: ActionDeps = {
  online: isOnline,
  send: (url, init) => netFetch(url, init),
  enqueue,
  isNetworkError,
};
