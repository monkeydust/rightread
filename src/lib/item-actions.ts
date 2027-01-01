/**
 * The core actions on a saved item: share, star, tick and delete.
 *
 * This is the one definition. A row in the list and the reader both draw
 * `ItemActions` from it, so what an article offers inside is what its row offers
 * outside: the same set, order, wording, icons and confirmation. To add an
 * action, add it here; it then appears in both places, and
 * `tests/item-actions.test.mts` fails if either place grows its own button.
 *
 * No React and no browser in this file, so the rules can be tested in Node.
 */

import type { OutboxOp } from "./outbox";

export type ItemActionId = "share" | "star" | "tick" | "delete";
export type ItemActionIcon = "people" | "star" | "check" | "undo" | "trash";

/** What decides which actions an item gets and how they read. */
export type ItemActionState = {
  digest: boolean;
  status: string;
  starred: boolean;
};

export type ItemAction = {
  id: ItemActionId;
  /** The accessible name and the tooltip. */
  label: string;
  icon: ItemActionIcon;
  /** Drawn in the accent colour, and for the star, filled. */
  active: boolean;
  danger: boolean;
  /** Asked before acting: the word on the button that replaces the icon. */
  confirm: string | null;
};

const isArchived = (state: ItemActionState) => state.status === "archived";

/** The actions an item offers, in the order they are drawn. */
export function itemActions(state: ItemActionState, title: string): ItemAction[] {
  const archived = isArchived(state);
  const actions: ItemAction[] = [];

  // Sharing starts from something you actually saved. A digest is a page
  // rightread wrote and is not worth a shelf.
  if (!state.digest) {
    actions.push({
      id: "share",
      label: `Share “${title}” with a group`,
      icon: "people",
      active: false,
      danger: false,
      confirm: null,
    });
  }

  actions.push({
    id: "star",
    label: state.starred ? "Remove star" : "Star",
    icon: "star",
    active: state.starred,
    danger: false,
    confirm: null,
  });

  actions.push({
    id: "tick",
    label: archived ? "Move back to queue" : "Mark as done",
    icon: archived ? "undo" : "check",
    active: false,
    danger: false,
    confirm: null,
  });

  actions.push({
    id: "delete",
    label: "Delete",
    icon: "trash",
    active: false,
    danger: true,
    confirm: "Delete?",
  });

  return actions;
}

/** The change star or tick asks the server for, as an absolute value. */
export function patchFor(
  id: "star" | "tick",
  state: ItemActionState
): Record<string, unknown> {
  if (id === "star") return { starred: !state.starred };
  return { status: isArchived(state) ? "unread" : "archived" };
}

/**
 * The list an item sits in. After tick or delete inside an article the reader
 * goes here: the article has left that list, which is what the same tap on its
 * row shows.
 */
export function listFor(status: string): "/" | "/archive" {
  return status === "archived" ? "/archive" : "/";
}

/**
 * Fields whose value is absolute, and so safe to queue and replay later.
 *
 * `retry` is absent on purpose: it asks the server to go and fetch a page, which
 * is the one thing that cannot be done from a queue, and replaying it an hour
 * later against an item that has since extracted would be pointless work.
 * `move` is absent because it is relative; see the note in lib/outbox.ts.
 */
const QUEUEABLE = new Set(["starred", "status", "kind", "progress"]);

export function isQueueable(body: Record<string, unknown>): boolean {
  return Object.keys(body).every((k) => QUEUEABLE.has(k));
}

/** What the network and the outbox look like to the two functions below. */
export type ActionDeps = {
  online: () => boolean;
  /** A request that can give up: `netFetch` in the app. */
  send: (url: string, init: RequestInit) => Promise<Response>;
  enqueue: (op: OutboxOp) => Promise<void>;
  isNetworkError: (err: unknown) => boolean;
};

/**
 * `done`: the server has it. `queued`: it is in the outbox, so show it as done
 * now. `error`: it did not happen, and this is what to tell the reader.
 */
export type ActionResult =
  | { outcome: "done" }
  | { outcome: "queued"; op: OutboxOp }
  | { outcome: "error"; message: string };

/**
 * Sends one change to an item, or queues it when there is no connection.
 * Never throws.
 */
export async function sendPatch(
  deps: ActionDeps,
  itemId: string,
  body: Record<string, unknown>
): Promise<ActionResult> {
  const queueable = isQueueable(body);
  const op: OutboxOp = { kind: "patch-item", itemId, body };
  const queue = async (): Promise<ActionResult> => {
    await deps.enqueue(op);
    return { outcome: "queued", op };
  };

  // Known to be offline: do not make a request that can only time out.
  if (!deps.online()) {
    if (queueable) return queue();
    return {
      outcome: "error",
      message: "That needs a connection — it'll work again when you're back online.",
    };
  }

  try {
    const res = await deps.send(`/api/items/${itemId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: unknown };
      return {
        outcome: "error",
        message: typeof data.error === "string" ? data.error : "Something went wrong",
      };
    }
    return { outcome: "done" };
  } catch (err) {
    // Went offline mid-request. Same treatment as having been offline all
    // along: the browser's own "Failed to fetch" tells a reader nothing.
    if (deps.isNetworkError(err)) {
      if (queueable) return queue();
      return { outcome: "error", message: "You're offline — that one needs a connection." };
    }
    return {
      outcome: "error",
      message: err instanceof Error ? err.message : "Something went wrong",
    };
  }
}

/** Deletes an item, or queues the deletion when there is no connection. Never throws. */
export async function sendDelete(deps: ActionDeps, itemId: string): Promise<ActionResult> {
  const op: OutboxOp = { kind: "delete-item", itemId };
  const queue = async (): Promise<ActionResult> => {
    await deps.enqueue(op);
    return { outcome: "queued", op };
  };

  if (!deps.online()) return queue();

  try {
    const res = await deps.send(`/api/items/${itemId}`, { method: "DELETE" });
    if (!res.ok) return { outcome: "error", message: "Could not delete" };
    return { outcome: "done" };
  } catch (err) {
    if (deps.isNetworkError(err)) return queue();
    return {
      outcome: "error",
      message: err instanceof Error ? err.message : "Could not delete",
    };
  }
}

/**
 * An item's state with the changes still waiting in the outbox applied, oldest
 * first.
 *
 * A page or a list that came out of the cache shows the item as the server last
 * described it. A star, a tick or a delete made offline since then is in the
 * outbox, and this is how the screen still shows it as done.
 */
export function withPending<T extends { status: string; starred: boolean }>(
  state: T,
  ops: readonly OutboxOp[],
  itemId: string
): T & { deleted: boolean } {
  let next: T & { deleted: boolean } = { ...state, deleted: false };
  for (const op of ops) {
    if (op.kind === "capture" || op.itemId !== itemId) continue;
    if (op.kind === "delete-item") {
      next = { ...next, deleted: true };
      continue;
    }
    if (typeof op.body.starred === "boolean") next = { ...next, starred: op.body.starred };
    if (op.body.status === "unread" || op.body.status === "archived") {
      next = { ...next, status: op.body.status };
    }
  }
  return next;
}

/**
 * A list as it should look while changes wait in the outbox: a deleted row is
 * gone, a starred row shows its star, and a row ticked out of this list is
 * gone from it.
 *
 * It cannot add a row: an item moved into this list while offline is not in
 * the copy being corrected, and appears at the next load from the server.
 */
export function listWithPending<T extends { id: string; status: string; starred: boolean }>(
  items: readonly T[],
  ops: readonly OutboxOp[],
  listStatus: string
): T[] {
  if (ops.length === 0) return [...items];
  const out: T[] = [];
  for (const item of items) {
    const { deleted, ...rest } = withPending(item, ops, item.id);
    if (deleted || rest.status !== listStatus) continue;
    out.push(rest as unknown as T);
  }
  return out;
}
