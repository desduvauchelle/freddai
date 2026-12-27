import { createElement, useEffect, useRef } from "react"

/**
 * Framework-level registry of open modal surfaces (Sheet / Dialog content).
 * Hosts that need to know "is any web modal showing?" (e.g. the iOS native shell lifting the
 * webview to a full-screen layer) subscribe here instead of tracking each modal by hand.
 *
 * Content registers when it mounts and unregisters when it unmounts. Radix keeps Content
 * mounted through the exit animation, so the count only drops after the close animation ends.
 */
export type ModalInfo = {
  id: string
  kind: "sheet" | "dialog"
  /** The iOS shell may show this one as a real UIKit sheet instead of a web bottom sheet. */
  hostable?: boolean
  /** Closing, but still mounted for its exit animation. */
  closing?: boolean
  /** Must not be dismissed right now (a request is in flight). */
  locked?: boolean
  close?: () => void
}

let modals: readonly ModalInfo[] = []
let nextId = 0
const listeners = new Set<(count: number) => void>()

function publish(next: readonly ModalInfo[]) {
  modals = next
  for (const listener of [...listeners]) listener(modals.length)
}

/** Open modals, oldest first. A new array on every change. */
export function getOpenModals(): readonly ModalInfo[] {
  return modals
}

export function getOpenModalCount(): number {
  return modals.length
}

export function subscribeOpenModals(listener: (count: number) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function registerOpenModal(info: Partial<ModalInfo> = {}): () => void {
  const id = info.id ?? `modal-${++nextId}`
  publish([...modals, { kind: "dialog", ...info, id }])
  let done = false
  return () => {
    if (done) return
    done = true
    publish(modals.filter((modal) => modal.id !== id))
  }
}

export function updateOpenModal(id: string, patch: Partial<Omit<ModalInfo, "id">>): void {
  if (!modals.some((modal) => modal.id === id)) return
  publish(modals.map((modal) => (modal.id === id ? { ...modal, ...patch } : modal)))
}

function ModalRegistration({ kind, info }: { kind: ModalInfo["kind"]; info?: Omit<ModalInfo, "kind"> }) {
  const { id, hostable, closing, locked, close } = info ?? {}
  const latest = useRef(info)
  useEffect(() => {
    latest.current = info
  })
  // Registers complete: a listener acts on the very first notification.
  useEffect(() => registerOpenModal({ ...latest.current, kind, id }), [kind, id])
  useEffect(() => {
    if (id) updateOpenModal(id, { hostable, closing, locked, close })
  }, [id, hostable, closing, locked, close])
  return null
}

/** Render inside a Radix Content so it mounts/unmounts with the modal. */
export function modalRegistration(kind: ModalInfo["kind"] = "dialog", info?: Omit<ModalInfo, "kind">) {
  return createElement(ModalRegistration, { kind, info })
}
