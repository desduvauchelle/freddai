import { createElement, useEffect } from "react"

/**
 * Framework-level registry of open modal surfaces (Sheet / Dialog content).
 * Hosts that need to know "is any web modal showing?" (e.g. the iOS native shell lifting the
 * webview to a full-screen layer) subscribe here instead of tracking each modal by hand.
 *
 * Content registers when it mounts and unregisters when it unmounts. Radix keeps Content
 * mounted through the exit animation, so the count only drops after the close animation ends.
 */
let count = 0
const listeners = new Set<(count: number) => void>()

export function getOpenModalCount(): number {
  return count
}

export function subscribeOpenModals(listener: (count: number) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function registerOpenModal(): () => void {
  count += 1
  for (const listener of [...listeners]) listener(count)
  let done = false
  return () => {
    if (done) return
    done = true
    count -= 1
    for (const listener of [...listeners]) listener(count)
  }
}

function ModalRegistration() {
  useEffect(() => registerOpenModal(), [])
  return null
}

/** Render inside a Radix Content so it mounts/unmounts with the modal. */
export function modalRegistration() {
  return createElement(ModalRegistration)
}
