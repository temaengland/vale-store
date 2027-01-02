"use client";

import { useEffect, useRef, useState } from "react";

// Update 196: on a phone the Name / Description boxes in Items → Edit are too small to move the
// cursor in. Tapping them opens this full-screen editor: the whole text in a big box, the cursor
// goes anywhere, then "Done" (save to the form) or "Cancel".

export function useIsPhone() {
  const [phone, setPhone] = useState(false);
  useEffect(() => {
    const m = window.matchMedia("(max-width: 640px), (pointer: coarse) and (max-width: 900px)");
    const on = () => setPhone(m.matches);
    on();
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return phone;
}

export default function TextEditSheet({
  title,
  value,
  singleLine,
  limit,
  onDone,
  onCancel,
}: {
  title: string;
  value: string;
  singleLine?: boolean; // the Name: no line breaks
  limit?: number; // show a counter; red above it (eBay title = 80)
  onDone: (v: string) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState(value);
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    // cursor at the end of the text
    const n = el.value.length;
    el.setSelectionRange(n, n);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  const over = limit ? text.length > limit : false;

  return (
    <div className="fixed inset-0 z-[60] flex flex-col bg-white" role="dialog" aria-label={title}>
      <div className="flex items-center justify-between border-b border-border px-4 py-3">
        <button type="button" onClick={onCancel} className="text-sm text-muted">
          Cancel
        </button>
        <span className="text-sm font-medium">{title}</span>
        <button
          type="button"
          onClick={() => onDone(singleLine ? text.replace(/\s*\n+\s*/g, " ").trim() : text)}
          className="rounded-full bg-ink px-4 py-1.5 text-sm text-white"
        >
          Done
        </button>
      </div>
      <textarea
        ref={ref}
        value={text}
        onChange={(e) => setText(singleLine ? e.target.value.replace(/\n/g, " ") : e.target.value)}
        onKeyDown={(e) => {
          if (singleLine && e.key === "Enter") e.preventDefault();
        }}
        // 16px text: iPhone doesn't zoom the page in when typing
        className="w-full flex-1 resize-none p-4 text-base leading-relaxed outline-none"
        style={{ fontSize: 16 }}
      />
      {limit ? (
        <div className={`border-t border-border px-4 py-2 text-right text-xs ${over ? "text-red-600" : "text-muted"}`}>
          {text.length} / {limit}
          {over ? " — longer than an eBay title" : ""}
        </div>
      ) : null}
    </div>
  );
}
