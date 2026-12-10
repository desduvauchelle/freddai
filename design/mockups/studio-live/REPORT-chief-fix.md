# Studio Master Chief pane fix

## Proven cause
The pane showed "This conversation did not load..." (DesktopApp.tsx ConversationPane, `transcriptMissing`: `task.transcriptLoaded === false` with summary.message_count > 0, after 3s). The host only sends transcripts for threads in the snapshot scope. DesktopApp.tsx:1094 `scopeKey` includes the commander thread only when `dashboardCallActive || commanderOpen`, and home threads are excluded (`home ? [] : openIds`). Studio renders the chief thread inline on home with none of those true, so its transcript was never in scope. (Classic's CommanderView selects the thread, which puts it in openIds.) The live screenshot design/mockups/studio-live/live-app-studio.png shows exactly this message.

## Changes (all packages/app/src/desktop)
- HomeView.tsx (~360): new `chiefThread` state; the existing `onWatchThreads` effect now reports `[sheetThread, chiefThread]`; passes `onWatchCommanderThread={setChiefThread}` to StudioHome. This reuses the home-sheet scope path (`setHomeSheetThreads`), so no selection change and no navigation.
- StudioHome.tsx: `onWatchCommanderThread` prop, effect reporting the chief thread id (null on unmount); `chief.loaded` loading line ("Loading Master Chief...") while commander state loads.
- studio-home.css: `.studio-chief-thread .pane-title-thread { display: none }` hides the auto title header in Studio's left pane only; `.studio-chief-loading` style.
- Scroll-to-bottom already handled by ConversationPane (pinTranscriptToBottom on mount), unchanged.
- New test StudioHome.chief-thread.test.tsx: asserts onWatchThreads gets ["chief-1"] and [] on unmount; asserts loading state.

## Checks
tsc --noEmit: clean. vitest StudioHome.chief-thread, StudioHome, studio-home, HomeView, DesktopApp.open-unloaded-thread: 5 files, 80 tests passed.
Not verified live after the fix (install relaunches Freddai).
