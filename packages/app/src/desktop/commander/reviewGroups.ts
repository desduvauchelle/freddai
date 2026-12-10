import type { Proposal, Todo } from "./api";

/** The fields grouping reads; the mobile and board to-do slices satisfy it. */
export type ReviewTodo = Pick<Todo, "id" | "title" | "status" | "owner" | "thread" | "updated_at">;
export const reviewTodos = <T extends ReviewTodo>(todos: readonly T[]) => todos.filter(t => t.status === "needs_review");

/** One card's worth of review to-dos: `primary` is shown, `merged` are other to-dos for the same thread that the card also answers. `key` is stable (`thread:<id>` or `todo:<id>`). */
export type ReviewGroup<T extends ReviewTodo = Todo> = { key: string; primary: T; merged: T[] };
const byRecent = (a: ReviewTodo, b: ReviewTodo) => Date.parse(b.updated_at) - Date.parse(a.updated_at) || 0;
/**
 * Review to-dos grouped by identity: the same `thread` means the same piece of work (e.g. the auto-created `owner: "thread"` to-do plus the one the
 * Commander added), so they merge into one group. The curated (non-`thread`-owned) to-do is the primary, else the most recently updated. To-dos without a thread stay alone.
 * A group already represented by a pending proposal (its `todo_id` is a member) is left out: that proposal card names the to-do ("For to-do") and carries the decision.
 */
export function groupReviewTodos<T extends ReviewTodo>(todos: readonly T[], proposals: readonly Pick<Proposal, "status" | "todo_id">[] = []): ReviewGroup<T>[] {
  const covered = new Set(proposals.filter(p => p.status === "pending").map(p => p.todo_id).filter((id): id is string => !!id));
  const order: string[] = [], members = new Map<string, T[]>();
  for (const t of reviewTodos(todos)) {
    const key = t.thread ? `thread:${t.thread}` : `todo:${t.id}`;
    if (!members.has(key)) { members.set(key, []); order.push(key); }
    members.get(key)!.push(t);
  }
  return order.flatMap(key => {
    const all = members.get(key)!;
    if (all.some(t => covered.has(t.id))) return [];
    const ranked = [...all].sort(byRecent), primary = ranked.find(t => t.owner !== "thread") ?? ranked[0];
    return [{ key, primary, merged: ranked.filter(t => t !== primary) }];
  });
}

/** Titles of the merged to-dos that add something to the shown title (for the "Also:" line). */
export const alsoTitles = (title: string, merged: readonly { title: string }[]) => {
  const seen = new Set([title.trim().toLowerCase()]), out: string[] = [];
  for (const m of merged) { const t = m.title.trim(), k = t.toLowerCase(); if (t && !seen.has(k)) { seen.add(k); out.push(t); } }
  return out;
};
