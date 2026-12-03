/**
 * Returns true if at least one of the given elements is rendered on screen.
 *
 * An element inside a `display: none` ancestor (for example an inactive tab
 * that stays mounted but hidden) has no client rects. Unlike `offsetParent`,
 * this also works for `position: fixed` elements such as modals.
 *
 * @param elements - Elements to check; `null`/`undefined` entries count as not visible
 */
export function isAnyElementVisible(elements: ReadonlyArray<Element | null | undefined>): boolean {
  return elements.some((el) => {
    if (!el || el.getClientRects().length === 0) return false;
    // DFO fork (12.3.26): inactive tabs are now visibility:hidden (they keep
    // their layout), so also check the visibility property.
    const check = (el as Element & {
      checkVisibility?: (opts?: { visibilityProperty?: boolean }) => boolean;
    }).checkVisibility;
    return check ? check.call(el, { visibilityProperty: true }) : true;
  });
}
