import { useEffect, useRef } from 'react';

export const ESC_PRIORITY = {
  PANEL: 10,
  MODAL: 20,
  PREVIEW: 30,
  CONFIRM: 40
} as const;

type EscLayer =
  | { id: number; mode: 'close'; priority: number; onCloseRef: { current: () => void } }
  | { id: number; mode: 'retain'; priority: number };

let nextLayerId = 1;
const layerStack: EscLayer[] = [];
let listening = false;

export function hasActiveEscRetainLayer(): boolean {
  return layerStack.some((layer) => layer.mode === 'retain');
}

function handleGlobalKeyDown(e: KeyboardEvent) {
  if (e.key !== 'Escape' || e.isComposing) return;
  if (layerStack.length === 0) return;

  // Preserve confirmation dialogs (delete confirm, cancel confirm, etc.)
  // and prevent ESC from closing underlying functional modals while a confirm dialog is open.
  if (hasActiveEscRetainLayer()) {
    return;
  }

  // Pick the highest-priority close layer (breaking ties by most-recently pushed LIFO order)
  let bestLayer: Extract<EscLayer, { mode: 'close' }> | null = null;
  for (let i = 0; i < layerStack.length; i += 1) {
    const layer = layerStack[i];
    if (layer.mode !== 'close') continue;
    if (!bestLayer || layer.priority >= bestLayer.priority) {
      bestLayer = layer;
    }
  }

  if (bestLayer) {
    e.preventDefault();
    bestLayer.onCloseRef.current();
  }
}

function syncListener() {
  if (layerStack.length > 0 && !listening) {
    window.addEventListener('keydown', handleGlobalKeyDown);
    listening = true;
  } else if (layerStack.length === 0 && listening) {
    window.removeEventListener('keydown', handleGlobalKeyDown);
    listening = false;
  }
}

function pushLayer(layer: EscLayer) {
  layerStack.push(layer);
  syncListener();
}

function removeLayer(id: number) {
  const idx = layerStack.findIndex((item) => item.id === id);
  if (idx >= 0) {
    layerStack.splice(idx, 1);
    syncListener();
  }
}

/**
 * Registers a functional modal/popup to close when pressing ESC (ordered by priority, then LIFO).
 * Automatically paused if any confirmation dialog (`useEscRetain`) is open.
 */
export function useEscClose(
  open: boolean,
  onClose: () => void,
  disabled = false,
  priority: number = ESC_PRIORITY.MODAL
) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open || disabled) return;
    const id = nextLayerId++;
    pushLayer({ id, mode: 'close', priority, onCloseRef });
    return () => removeLayer(id);
  }, [open, disabled, priority]);
}

/**
 * Registers a confirmation dialog (e.g. delete/remove/cancel confirm) that must
 * NOT be dismissed by pressing ESC, and also blocks ESC from closing modals beneath it.
 */
export function useEscRetain(open: boolean) {
  useEffect(() => {
    if (!open) return;
    const id = nextLayerId++;
    pushLayer({ id, mode: 'retain', priority: ESC_PRIORITY.CONFIRM });
    return () => removeLayer(id);
  }, [open]);
}
