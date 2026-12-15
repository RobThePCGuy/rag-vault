import { useCallback, useEffect, useRef, useState } from 'react'
import { useSelection } from '../../contexts/SelectionContext'
import { useNavigationHistory } from '../../hooks/useNavigationHistory'
import { useResizablePanel } from '../../hooks/useResizablePanel'
import { useShortcuts } from '../../hooks/useShortcuts'
import { CommandPalette } from '../CommandPalette'
import { CenterPane } from './CenterPane'
import { LeftRail } from './LeftRail'
import { ResizeHandle } from './ResizeHandle'
import { RightRail } from './RightRail'

export function WorkstationShell() {
  const leftPanel = useResizablePanel({
    storageKey: 'left-rail',
    defaultWidth: 220,
    min: 180,
    max: 320,
  })

  const rightPanel = useResizablePanel({
    storageKey: 'right-rail',
    defaultWidth: 300,
    min: 240,
    max: 420,
  })

  // Below 1024px the open right rail floats over the page (see tokens.css). There
  // it acts as a drawer with its own state: closed on load, closed by Escape or a
  // click outside. The saved collapsed preference only governs wide windows, so
  // opening the rail on a wide screen no longer leaves it covering a narrow one.
  const narrowQuery = '(max-width: 1024px)'
  const [isNarrow, setIsNarrow] = useState(() => window.matchMedia(narrowQuery).matches)
  const [drawerOpen, setDrawerOpen] = useState(false)
  useEffect(() => {
    const mq = window.matchMedia(narrowQuery)
    const onChange = (e: MediaQueryListEvent) => {
      setIsNarrow(e.matches)
      setDrawerOpen(false)
    }
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  useEffect(() => {
    if (!isNarrow || !drawerOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDrawerOpen(false)
    }
    const onPointer = (e: PointerEvent) => {
      if (!(e.target as Element | null)?.closest('.ws-right-rail')) setDrawerOpen(false)
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('pointerdown', onPointer)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('pointerdown', onPointer)
    }
  }, [isNarrow, drawerOpen])
  const rightCollapsed = isNarrow ? !drawerOpen : rightPanel.collapsed
  const toggleRight = useCallback(() => {
    if (isNarrow) setDrawerOpen((open) => !open)
    else rightPanel.toggleCollapsed()
  }, [isNarrow, rightPanel.toggleCollapsed])

  // Navigation history - tracks doc selections for back/forward
  const { selection, select } = useSelection()
  const navHistory = useNavigationHistory()
  const isNavAction = useRef(false)

  // Push to history when selection changes (but not from back/forward navigation)
  // biome-ignore lint/correctness/useExhaustiveDependencies: navHistory.push excluded to prevent re-render loop
  useEffect(() => {
    if (isNavAction.current) {
      isNavAction.current = false
      return
    }
    if (selection.docId) {
      navHistory.push(selection.docId, selection.chunkIndex)
    }
  }, [selection.docId, selection.chunkIndex])

  const handleNavigateBack = useCallback(() => {
    const entry = navHistory.goBack()
    if (entry) {
      isNavAction.current = true
      select({ docId: entry.docId, chunkIndex: entry.chunkIndex, source: 'backlink' })
    }
  }, [navHistory, select])

  const handleNavigateForward = useCallback(() => {
    const entry = navHistory.goForward()
    if (entry) {
      isNavAction.current = true
      select({ docId: entry.docId, chunkIndex: entry.chunkIndex, source: 'backlink' })
    }
  }, [navHistory, select])

  useShortcuts({
    onToggleLeftRail: leftPanel.toggleCollapsed,
    onToggleRightRail: toggleRight,
    onNavigateBack: handleNavigateBack,
    onNavigateForward: handleNavigateForward,
  })

  return (
    <div className="ws-shell">
      <CommandPalette />
      <LeftRail
        collapsed={leftPanel.collapsed}
        onToggle={leftPanel.toggleCollapsed}
        width={leftPanel.width}
      />
      {!leftPanel.collapsed && (
        <ResizeHandle
          direction="left"
          onResize={(delta) => leftPanel.setWidth(leftPanel.width + delta)}
        />
      )}
      <CenterPane />
      {!rightCollapsed && !isNarrow && (
        <ResizeHandle
          direction="right"
          onResize={(delta) => rightPanel.setWidth(rightPanel.width + delta)}
        />
      )}
      <RightRail collapsed={rightCollapsed} onToggle={toggleRight} width={rightPanel.width} />
    </div>
  )
}
