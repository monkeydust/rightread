"use client";

import Link from "next/link";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { netFetch } from "@/lib/connectivity";
import { pendingOps } from "@/lib/outbox";
import { invalidateArticleCache } from "@/lib/sw-invalidate";
import { listFor, patchFor, sendDelete, sendPatch, withPending } from "@/lib/item-actions";
import { actionDeps } from "@/lib/item-action-deps";
import { ItemActions } from "@/components/ItemActions";

type ReaderItemProps = {
  id: string;
  url: string;
  title: string;
  digest: boolean;
  status: string;
  starred: boolean;
};

type Live = { status: string; starred: boolean; deleted: boolean };

type ReaderItemValue = {
  item: ReaderItemProps;
  live: Live;
  busy: boolean;
  act: (id: "star" | "tick" | "delete") => void;
};

const ReaderItemContext = createContext<ReaderItemValue | null>(null);

function useReaderItem(): ReaderItemValue {
  const value = useContext(ReaderItemContext);
  if (!value) throw new Error("ReaderActions must be inside ReaderItem");
  return value;
}

/**
 * The article being read, and what its actions do here.
 *
 * The buttons themselves are `ItemActions`, the same component a row in the
 * list draws. This holds the item's state for the whole page, so the actions
 * in the top bar and the ones at the end of the article agree, and it decides
 * what the reader does afterwards: a star stays on the page; a tick or a delete
 * goes back to the list the article was in, because the article has left it.
 */
export function ReaderItem({
  item,
  children,
}: {
  item: ReaderItemProps;
  children: React.ReactNode;
}) {
  const router = useRouter();
  const [live, setLive] = useState<Live>({
    status: item.status,
    starred: item.starred,
    deleted: false,
  });
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  /** Set by the first tap, so a slow answer to the check below cannot undo it. */
  const touched = useRef(false);

  /*
   * This page may be a cached copy: the worker serves the one it has and
   * fetches a new one for next time, so the star and the tick in the HTML can
   * be a visit out of date. Ask the server what they are now (it fails at once
   * offline), then apply whatever is still waiting in the outbox, so a change
   * made on a plane still shows as made.
   */
  useEffect(() => {
    let cancelled = false;
    (async () => {
      let server: { status?: unknown; starred?: unknown } | null = null;
      try {
        const res = await netFetch(`/api/items/${item.id}`, { cache: "no-store" });
        if (res.ok) server = await res.json();
      } catch {
        // Offline: the page's own copy, plus the outbox, is the best there is.
      }
      const ops = await pendingOps();
      if (cancelled || touched.current) return;
      setLive((current) =>
        withPending(
          {
            status: typeof server?.status === "string" ? server.status : current.status,
            starred: typeof server?.starred === "boolean" ? server.starred : current.starred,
          },
          ops,
          item.id
        )
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [item.id]);

  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => setNote(null), 5000);
    return () => clearTimeout(timer);
  }, [note]);

  const act = useCallback(
    async (id: "star" | "tick" | "delete") => {
      touched.current = true;
      setNote(null);

      if (id === "star") {
        // Applies at once, as on a row, and is taken back only if the server
        // refuses it. Queued offline counts as done.
        const before = live;
        setLive({ ...before, starred: !before.starred });
        const result = await sendPatch(actionDeps, item.id, patchFor("star", { ...before, digest: item.digest }));
        if (result.outcome === "error") {
          setLive(before);
          setNote(result.message);
        }
        return;
      }

      // Tick and delete take the article out of the list it was in, so the
      // reader goes back to that list, as if the row had been tapped there.
      // A server refusal is different: stay put rather than imply it happened.
      setBusy(true);
      const list = listFor(live.status);
      const result =
        id === "tick"
          ? await sendPatch(actionDeps, item.id, patchFor("tick", { ...live, digest: item.digest }))
          : await sendDelete(actionDeps, item.id);
      if (result.outcome === "error") {
        setBusy(false);
        setNote(id === "tick" ? "Couldn't save that" : result.message);
        return;
      }
      // A deleted article must not stay behind as a page the worker can serve.
      if (id === "delete") await invalidateArticleCache(`/read/${item.id}`);
      router.push(list);
      if (result.outcome === "done") router.refresh();
    },
    [item.id, item.digest, live, router]
  );

  return (
    <ReaderItemContext.Provider
      value={{ item, live, busy: busy || live.deleted, act: (id) => void act(id) }}
    >
      {children}
      {(note || live.deleted) && (
        <p
          role="alert"
          className="no-print fixed inset-x-0 bottom-4 z-40 mx-auto w-fit max-w-[90vw] rounded-lg border px-3 py-2 text-[13px] shadow-lg"
          style={{ background: "var(--bg)", borderColor: "var(--border)", color: "var(--text)" }}
        >
          {note ?? "Deleted. It will go from your library when you're back online."}
        </p>
      )}
    </ReaderItemContext.Provider>
  );
}

/** Share, star, tick, delete for the article on this page. */
export function ReaderActions() {
  const { item, live, busy, act } = useReaderItem();
  return (
    <ItemActions
      item={{ ...item, status: live.status, starred: live.starred }}
      busy={busy}
      onAct={act}
    />
  );
}

/** Back to the list this article is in. */
export function ReaderBackLink() {
  const { live } = useReaderItem();
  return (
    <Link
      href={listFor(live.status)}
      className="shrink-0 rounded-md px-2 py-1.5 text-[13px] font-medium hover:bg-[var(--bg-subtle)]"
      style={{ color: "var(--text-muted)" }}
    >
      {live.status === "archived" ? "← Archive" : "← Queue"}
    </Link>
  );
}
