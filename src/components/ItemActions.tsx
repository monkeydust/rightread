"use client";

import { useState } from "react";
import { itemActions, type ItemAction, type ItemActionState } from "@/lib/item-actions";
import { Star, Check, Undo, Trash } from "@/components/icons";
import { ShareToGroup } from "@/components/ShareToGroup";

export function IconButton({
  label,
  onClick,
  disabled,
  active,
  danger,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  active?: boolean;
  danger?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      aria-pressed={active}
      title={label}
      className={`grid h-9 w-9 place-items-center rounded-md transition-colors
        disabled:opacity-25 disabled:cursor-default
        ${danger ? "hover:bg-red-500/10 hover:text-red-600" : "hover:bg-[var(--bg-subtle)]"}`}
      style={{ color: active ? "var(--accent)" : "var(--text-muted)" }}
    >
      {children}
    </button>
  );
}

function glyph(action: ItemAction) {
  switch (action.icon) {
    case "star":
      return <Star filled={action.active} />;
    case "check":
      return <Check />;
    case "undo":
      return <Undo />;
    case "trash":
      return <Trash />;
    case "people":
      // Drawn by ShareToGroup, which owns its button and its panel.
      return null;
  }
}

/**
 * The core actions on an item: share, star, tick, delete.
 *
 * The only place these buttons are drawn. A row in the list and the reader
 * both render this, and what it draws comes from `itemActions()`, so the two
 * cannot offer different things. The caller decides only what happens after an
 * action (a row updates its list, the reader leaves the article).
 */
export function ItemActions({
  item,
  busy = false,
  onAct,
}: {
  item: ItemActionState & { url: string; title: string };
  busy?: boolean;
  onAct: (id: "star" | "tick" | "delete") => void;
}) {
  const [confirming, setConfirming] = useState(false);

  return (
    // `relative` so the share panel hangs from the right edge of the whole
    // group, not from its own button: in the reader's bar the button sits too
    // far left for a panel that wide to stay on a phone's screen.
    <div className="relative flex shrink-0 items-center gap-0.5" data-item-actions>
      {itemActions(item, item.title).map((action) => {
        if (action.id === "share") {
          return (
            <ShareToGroup
              key={action.id}
              url={item.url}
              label={action.label}
              anchor="parent"
              disabled={busy}
            />
          );
        }

        const id = action.id;
        if (action.confirm && confirming) {
          return (
            <button
              key={id}
              type="button"
              onClick={() => {
                setConfirming(false);
                onAct(id);
              }}
              onBlur={() => setConfirming(false)}
              autoFocus
              className="h-9 rounded-md px-2 text-[12px] font-medium text-red-600 hover:bg-red-500/10"
            >
              {action.confirm}
            </button>
          );
        }

        return (
          <IconButton
            key={id}
            label={action.label}
            onClick={() => (action.confirm ? setConfirming(true) : onAct(id))}
            disabled={busy}
            // Only the star is a toggle with a pressed state.
            active={id === "star" ? action.active : undefined}
            danger={action.danger}
          >
            {glyph(action)}
          </IconButton>
        );
      })}
    </div>
  );
}
