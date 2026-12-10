"use client"

import * as React from "react"
import { Toaster as Sonner, toast, type ToasterProps } from "sonner"

// The app toggles `.dark` on <html> (see use-system-appearance), so follow that
// instead of next-themes.
function useDocumentTheme(): "light" | "dark" {
  const read = () =>
    typeof document !== "undefined" &&
    document.documentElement.classList.contains("dark")
      ? "dark"
      : "light"
  const [theme, setTheme] = React.useState<"light" | "dark">(read)
  React.useEffect(() => {
    const root = document.documentElement
    const observer = new MutationObserver(() => setTheme(read()))
    observer.observe(root, { attributes: true, attributeFilter: ["class"] })
    setTheme(read())
    return () => observer.disconnect()
  }, [])
  return theme
}

function Toaster({ style, ...props }: ToasterProps) {
  const theme = useDocumentTheme()
  return (
    <Sonner
      theme={theme}
      className="toaster group"
      // Persistent cards (e.g. the show-and-tell recording card with its Stop
      // button) live in this stack: never collapse them behind a newer toast.
      expand
      visibleToasts={6}
      // Radix modals set body pointer-events:none and sit at high z-index;
      // keep toasts clickable and above them.
      style={
        {
          "--normal-bg": "var(--popover)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "var(--border)",
          pointerEvents: "auto",
          zIndex: 2147483000,
          ...style,
        } as React.CSSProperties
      }
      {...props}
    />
  )
}

export { Toaster, toast }
