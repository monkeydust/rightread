"use client";

import { useEffect, useRef, useState } from "react";
import { CopyArticle } from "@/components/CopyArticle";

type Theme = "light" | "sepia" | "dark";

const SCALES = [0.85, 0.925, 1, 1.1, 1.25, 1.45];
const WIDTHS = ["34rem", "40rem", "48rem"];

/**
 * Reader chrome: theme, text size, width and copy. (Share, star, tick and
 * delete are `ReaderActions`, the same buttons a row in the list has.)
 *
 * Preferences are per-device (a phone and a desktop want different sizes), so
 * they live in localStorage and are applied to <html> by the inline script in
 * the root layout — before first paint, so there is no flash of default type.
 * This component only edits them.
 */
export function ReaderControls({
  itemId,
  title,
  initialProgress,
}: {
  itemId: string;
  title: string;
  initialProgress: number;
}) {
  const [open, setOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);

  useReadingProgress(itemId, initialProgress);

  return (
    <div className="no-print flex items-center gap-1">
      <div className="relative">
        <button
          ref={toggleRef}
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-label="Display settings"
          className="grid h-9 w-9 place-items-center rounded-md hover:bg-[var(--bg-subtle)]"
          style={{ color: "var(--text-muted)" }}
        >
          Aa
        </button>

        {/* Mounted only on open, which is always after hydration — so the
            panel can read localStorage directly without an SSR mismatch. */}
        {open && (
          <DisplayPanel
            title={title}
            onClose={() => setOpen(false)}
            toggleRef={toggleRef}
          />
        )}
      </div>

      {/* On a phone the bar is full, so Copy is in the panel above instead. */}
      <div className="hidden sm:block">
        <CopyArticle title={title} />
      </div>
    </div>
  );
}

function readIndex(key: string, max: number, fallback: number): number {
  const raw = Number(localStorage.getItem(key));
  return Number.isInteger(raw) && raw >= 0 && raw < max ? raw : fallback;
}

function DisplayPanel({
  title,
  onClose,
  toggleRef,
}: {
  title: string;
  onClose: () => void;
  toggleRef: React.RefObject<HTMLButtonElement | null>;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  // Lazy initialisers: this component never renders on the server.
  const [scaleIndex, setScaleIndex] = useState(() =>
    readIndex("rr:scale", SCALES.length, 2),
  );
  const [widthIndex, setWidthIndex] = useState(() =>
    readIndex("rr:width", WIDTHS.length, 0),
  );
  const [theme, setTheme] = useState<Theme | "">(
    () => (localStorage.getItem("rr:theme") as Theme) ?? "",
  );

  function applyScale(index: number) {
    setScaleIndex(index);
    document.documentElement.style.setProperty(
      "--reader-scale",
      String(SCALES[index]),
    );
    localStorage.setItem("rr:scale", String(index));
  }

  function applyWidth(index: number) {
    setWidthIndex(index);
    document.documentElement.style.setProperty("--reader-width", WIDTHS[index]);
    localStorage.setItem("rr:width", String(index));
  }

  function applyTheme(next: Theme) {
    setTheme(next);
    document.documentElement.setAttribute("data-theme", next);
    localStorage.setItem("rr:theme", next);
    // Keep the phone's status-bar tint in step with the chosen theme. sepia's
    // app chrome (--bg) stays cream, so only dark goes black.
    const bar = next === "dark" ? "#000000" : "#faf9f5";
    let meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement("meta");
      meta.setAttribute("name", "theme-color");
      document.head.appendChild(meta);
    }
    meta.setAttribute("content", bar);
  }

  // Close on any click outside the panel, and on Escape.
  //
  // This replaced a `fixed inset-0` click-away overlay, which silently did not
  // work: the reader header uses `backdrop-blur`, and backdrop-filter creates a
  // containing block for fixed-position descendants — so the overlay only
  // covered the header strip, and clicks in the article never reached it. A
  // document-level listener has no such dependency on ancestor styles.
  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      // The toggle button handles its own close; ignoring it here stops the
      // two firing together and re-opening the panel immediately.
      if (panelRef.current?.contains(target)) return;
      if (toggleRef.current?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose, toggleRef]);

  return (
    <div
      ref={panelRef}
      className="absolute right-0 z-30 mt-1 w-60 rounded-xl border p-3 shadow-lg"
      style={{ borderColor: "var(--border)", background: "var(--bg)" }}
    >
      <Row label="Text size">
        <Stepper
          onDown={() => applyScale(Math.max(0, scaleIndex - 1))}
          onUp={() => applyScale(Math.min(SCALES.length - 1, scaleIndex + 1))}
          downDisabled={scaleIndex === 0}
          upDisabled={scaleIndex === SCALES.length - 1}
        />
      </Row>

      <Row label="Width">
        <Stepper
          onDown={() => applyWidth(Math.max(0, widthIndex - 1))}
          onUp={() => applyWidth(Math.min(WIDTHS.length - 1, widthIndex + 1))}
          downDisabled={widthIndex === 0}
          upDisabled={widthIndex === WIDTHS.length - 1}
        />
      </Row>

      <Row label="Theme">
        <div className="flex gap-1">
          {(["light", "sepia", "dark"] as Theme[]).map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => applyTheme(t)}
              aria-label={t}
              aria-pressed={theme === t}
              className="h-7 w-7 rounded-full border-2"
              /* Swatches are literal so each shows its own theme, not the
                   active one — keep in sync with globals.css. */
              style={{
                background:
                  t === "light"
                    ? "#faf9f5"
                    : t === "sepia"
                      ? "#f2e9d8"
                      : "#000000",
                borderColor: theme === t ? "var(--accent)" : "var(--border)",
              }}
            />
          ))}
        </div>
      </Row>

      <div className="sm:hidden">
        <Row label="Article text">
          <CopyArticle title={title} />
        </Row>
      </div>
    </div>
  );
}

/**
 * Restores the saved scroll position on open, then saves it while scrolling
 * (throttled) and once on the way out.
 */
function useReadingProgress(itemId: string, initialProgress: number) {
  const restored = useRef(false);

  useEffect(() => {
    if (restored.current) return;
    restored.current = true;
    if (initialProgress > 0.02 && initialProgress < 0.98) {
      const scrollable =
        document.documentElement.scrollHeight - window.innerHeight;
      window.scrollTo({
        top: scrollable * initialProgress,
        behavior: "instant",
      });
    }
  }, [initialProgress]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let latest = initialProgress;

    const save = () => {
      // sendBeacon survives the page being closed; fetch would be cancelled.
      navigator.sendBeacon?.(
        `/api/items/${itemId}/progress`,
        new Blob([JSON.stringify({ progress: latest })], {
          type: "application/json",
        }),
      );
    };

    const onScroll = () => {
      const scrollable =
        document.documentElement.scrollHeight - window.innerHeight;
      latest = scrollable > 0 ? Math.min(1, window.scrollY / scrollable) : 0;
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        save();
      }, 2000);
    };

    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("pagehide", save);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("pagehide", save);
      if (timer) clearTimeout(timer);
      save();
    };
  }, [itemId, initialProgress]);
}

function Row({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-center justify-between py-1.5">
      <span className="text-[13px]" style={{ color: "var(--text-muted)" }}>
        {label}
      </span>
      {children}
    </div>
  );
}

function Stepper({
  onDown,
  onUp,
  downDisabled,
  upDisabled,
}: {
  onDown: () => void;
  onUp: () => void;
  downDisabled: boolean;
  upDisabled: boolean;
}) {
  const cls =
    "grid h-7 w-7 place-items-center rounded-md border text-sm disabled:opacity-30";
  return (
    <div className="flex gap-1">
      <button
        type="button"
        onClick={onDown}
        disabled={downDisabled}
        className={cls}
        style={{ borderColor: "var(--border)" }}
        aria-label="Decrease"
      >
        −
      </button>
      <button
        type="button"
        onClick={onUp}
        disabled={upDisabled}
        className={cls}
        style={{ borderColor: "var(--border)" }}
        aria-label="Increase"
      >
        +
      </button>
    </div>
  );
}
