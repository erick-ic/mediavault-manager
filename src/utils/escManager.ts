import { useEffect, useRef } from 'react';

type EscLayer =
  | { id: number; mode: 'close'; onCloseRef: { current: () => void } }
  | { id: number; mode: 'retain' };

let nextLayerId = 1;
const layerStack: EscLayer[] = [];
let listening = false;

function handleGlobalKeyDown(e: KeyboardEvent) {
  if (e.key !== 'Escape' || e.isComposing) return;
  if (layerStack.length === 0) return;

  // Preserve confirmation dialogs (delete confirm, cancel confirm, etc.)
  // and prevent ESC from closing underlying functional modals while a confirm dialog is open.
  if (layerStack.some((layer) => layer.mode === 'retain')) {
    return;
  }

  for (let i = layerStack.length - 1; i >= 0; i -= 1) {
    const layer = layerStack[i];
    if (layer.mode === 'close') {
      e.preventDefault();
      layer.onCloseRef.current();
      return;
    }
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
 * Registers a functional modal/popup to close when pressing ESC (LIFO order).
 * Automatically paused if any confirmation dialog (`useEscRetain`) is open.
 */
export function useEscClose(open: boolean, onClose: () => void, disabled = false) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open || disabled) return;
    const id = nextLayerId++;
    pushLayer({ id, mode: 'close', onCloseRef });
    return () => removeLayer(id);
  }, [open, disabled]);
}

/**
 * Registers a confirmation dialog (e.g. delete/remove/cancel confirm) that must
 * NOT be dismissed by pressing ESC, and also blocks ESC from closing modals beneath it.
 */
export function useEscRetain(open: boolean) {
  useEffect(() => {
    if (!open) return;
    const id = nextLayerId++;
    pushLayer({ id, mode: 'retain' });
    return () => removeLayer(id);
  }, [open]);
}
