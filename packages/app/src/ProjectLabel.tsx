import { formatProjectName } from "./projectName";

const UPPERCASE_KEY = "freddai.projectNameUppercase";
/** The shared "Uppercase project names" preference as stored by the desktop app; false when unset or unreadable. */
function storedUppercase(): boolean {
  try { return JSON.parse(localStorage.getItem(UPPERCASE_KEY) || "null") === true; } catch { return false; }
}
/**
 * A project's name as the thread sidebar shows it: bold, in the project's theme colour (`project.color`),
 * cased by the "Uppercase project names" setting. Pass `uppercase` where the setting does not live in localStorage (companion).
 */
export function ProjectLabel({ name, color, uppercase, className, title }: { name: string | null | undefined; color?: string; uppercase?: boolean; className?: string; title?: string }) {
  return <strong className={className} title={title} style={{ color }}>{formatProjectName(name, uppercase ?? storedUppercase())}</strong>;
}
