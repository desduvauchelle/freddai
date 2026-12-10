import { useLayoutEffect, useState, type RefObject } from "react";

/** One shared selected-row indicator that slides between rows (CSS transition on transform). Re-measured after every render, so reorders and resizes are covered. */
export function ThreadSelectionBar({ listRef }: { listRef: RefObject<HTMLElement | null> }) {
  const [box, setBox] = useState<{ y: number; h: number } | null>(null);
  const measure = () => {
    const list = listRef.current, row = list?.querySelector<HTMLElement>(".task-row.task-selected");
    const next = list && row ? { y: Math.round(row.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop), h: Math.round(row.getBoundingClientRect().height) } : null;
    setBox(prev => prev?.y === next?.y && prev?.h === next?.h ? prev : next);
  };
  useLayoutEffect(measure);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    return () => observer.disconnect();
  }, [listRef]);
  return <div className="thread-selbar" aria-hidden="true" data-visible={box ? "true" : "false"} style={box ? { transform: `translateY(${box.y}px)`, height: box.h } : undefined} />;
}
