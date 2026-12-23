import { formatProjectName } from "./projectName";
import "./project-pill.css";

const UPPERCASE_KEY = "freddai.projectNameUppercase";
/** The shared "Uppercase project names" preference as stored by the desktop app; false when unset or unreadable. */
function storedUppercase(): boolean {
  try { return JSON.parse(localStorage.getItem(UPPERCASE_KEY) || "null") === true; } catch { return false; }
}

/**
 * THE project tag: a bordered pill with the project's colour dot on the left and its name (cased by the "Uppercase project names"
 * setting). Every place a project is shown as a tag/chip on a row or card must use this; do not hand-roll another recipe.
 * `uppercase` overrides the stored setting where it does not live in localStorage (companion).
 */
export function ProjectPill({ name, color, title, className, onClick, uppercase }: {
  name: string | null | undefined; color?: string | null; title?: string; className?: string; onClick?: () => void; uppercase?: boolean;
}) {
  if (!name) return null;
  const text = formatProjectName(name, uppercase ?? storedUppercase());
  const cls = className ? `project-pill ${className}` : "project-pill";
  const inner = <>
    <i className="project-pill-dot" style={{ background: color || "var(--muted-foreground)" }} aria-hidden="true" />
    <span className="project-pill-name">{text}</span>
  </>;
  return onClick
    ? <button type="button" className={cls} title={title ?? text} onClick={onClick}>{inner}</button>
    : <span className={cls} title={title ?? text}>{inner}</span>;
}

/**
 * A project shown as plain text in its own colour (no dot, no border), the same look as a project tile header. Use it inside dense
 * rows where a pill would be noise. Cased by the "Uppercase project names" setting like <ProjectPill>.
 */
export function ProjectName({ name, color, title, className, uppercase }: { name: string | null | undefined; color?: string | null; title?: string; className?: string; uppercase?: boolean }) {
  if (!name) return null;
  const text = formatProjectName(name, uppercase ?? storedUppercase());
  return <span className={className ? `project-name ${className}` : "project-name"} title={title ?? text} style={{ color: color || "var(--muted-foreground)" }}>{text}</span>;
}
