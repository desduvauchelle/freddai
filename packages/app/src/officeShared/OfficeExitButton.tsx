import { useEffect, useRef } from "react";
import { X } from "lucide-react";
import "./officeShared.css";

/** Escape exits the full-screen office wherever focus is (including <body> after a click on the scene). Anything inside that handled Escape first (an open options menu, a popover) calls preventDefault/stopPropagation, so only the next press exits. */
export function useEscapeToExit(onClose: () => void) {
  const latest = useRef(onClose);
  latest.current = onClose;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      latest.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
}

type Props = { onClick: () => void; buttonRef?: React.Ref<HTMLButtonElement> };

/** The one exit control of every full-screen office overlay: pinned top-right above the scene, icon plus visible text. */
export function OfficeExitButton({ onClick, buttonRef }: Props) {
  return <button ref={buttonRef} type="button" className="office-btn office-exit" title="Exit full screen (Esc)" onClick={onClick}><X size={16} aria-hidden="true" /><span>Exit full screen</span></button>;
}
