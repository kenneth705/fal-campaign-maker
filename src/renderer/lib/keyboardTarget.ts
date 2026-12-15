/** Shared native-keyboard ownership, including nested editable content and IME.
 * Buttons own activation keys only; their lingering focus must not disable J/K/L.
 */
export function keyboardTargetOwnsEvent(event: KeyboardEvent, modalOpen = false): boolean {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || modalOpen) return true
  const target =
    event.composedPath().find((node): node is Element => node instanceof Element) ??
    (event.target instanceof Element ? event.target : null)
  const ownerDocument = target?.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
  // Hand-authored dialogs must also own keys before focus is moved into them.
  if (ownerDocument?.querySelector('[role="dialog"][aria-modal="true"]:not([hidden])')) return true
  if (!target) return false
  if (
    target.closest('input, textarea, select, [role="textbox"], [role="combobox"], [role="dialog"]')
  )
    return true
  const editable = target.closest('[contenteditable]')
  if (editable && editable.getAttribute('contenteditable') !== 'false') return true
  if (target instanceof HTMLElement && target.isContentEditable) return true
  return Boolean(target.closest('button, summary') && (event.key === ' ' || event.key === 'Enter'))
}
