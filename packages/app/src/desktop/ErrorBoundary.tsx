import { Component, type ButtonHTMLAttributes, type ErrorInfo, type ReactNode } from "react";
import { reportUiError } from "./ui-error";
import "./error-boundary.css";

export interface ErrorBoundaryProps {
  /** Names this boundary in the log (for example "scout.item_panel"). */
  scope: string;
  title: string;
  /** When this changes the boundary drops its error and renders the children again. */
  resetKey?: unknown;
  /** Called at catch time; ids, kinds and booleans only, never content. */
  extra?: () => Record<string, unknown>;
  actions?: (reset: () => void) => ReactNode;
  /** page: fills the window. panel: fills its container. overlay: a dimmed layer with a docked card, same place as a side panel. */
  variant?: "page" | "panel" | "overlay";
  children?: ReactNode;
}

interface State { error: Error | null }

/** A render error inside `children` shows a visible, logged fallback here instead of unmounting the whole React tree. */
export class ErrorBoundary extends Component<ErrorBoundaryProps, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: unknown): State {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    let extra: Record<string, unknown> = {};
    try { extra = this.props.extra?.() ?? {}; } catch (e) { extra = { extraFailed: String(e) }; }
    reportUiError(this.props.scope, error, { componentStack: info.componentStack, ...extra });
  }

  componentDidUpdate(prev: ErrorBoundaryProps) {
    if (this.state.error && !Object.is(prev.resetKey, this.props.resetKey)) this.reset();
  }

  reset = () => { this.setState({ error: null }); };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const { title, actions, variant = "panel" } = this.props;
    return (
      <div className={`ueb ueb-${variant}`} data-testid="error-boundary">
        <div className="ueb-card" role="alert">
          <h2 className="ueb-title">{title}</h2>
          <p className="ueb-text">Something went wrong showing this. The error was saved to the log.</p>
          <pre className="ueb-message">{error.message || error.name}</pre>
          {actions && <div className="ueb-actions">{actions(this.reset)}</div>}
        </div>
      </div>
    );
  }
}

/** Button for ErrorBoundary actions. */
export function ErrorBoundaryButton({ primary, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { primary?: boolean }) {
  return <button type="button" {...props} className={`ueb-btn${primary ? " ueb-btn-primary" : ""}`} />;
}
