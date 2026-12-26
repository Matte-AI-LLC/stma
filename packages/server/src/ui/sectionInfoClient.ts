/** Add hover, focus and viewport placement to the native tap/keyboard control. */
export const sectionInfoJs = String.raw`
(function () {
  const infos = document.querySelectorAll('.section-info');
  if (!infos.length || !HTMLElement.prototype.showPopover) return;
  let active;
  function place() {
    if (!active) return;
    const { button, tip } = active;
    const box = button.getBoundingClientRect();
    const edge = 10, gap = 4;
    const width = document.documentElement.clientWidth;
    const height = window.innerHeight;
    if (!box.width || box.bottom <= 0 || box.top >= height) {
      tip.hidePopover();
      return;
    }
    const above = box.top - gap - edge;
    const below = height - box.bottom - gap - edge;
    const style = tip.style;
    style.inset = 'auto';
    style.margin = '0';
    style.maxHeight = Math.max(above, below) + 'px';
    const left = box.left + (box.width - tip.offsetWidth) / 2;
    style.left = Math.max(edge, Math.min(left, width - tip.offsetWidth - edge)) + 'px';
    // Leave the action or value below a heading visible when there is room above.
    style.top = (above >= tip.offsetHeight || above > below
      ? box.top - tip.offsetHeight - gap : box.bottom + gap) + 'px';
  }
  for (const info of infos) {
    const button = info.querySelector('button');
    const tip = info.querySelector('[popover]');
    let timer, pinned = false;
    function show() {
      clearTimeout(timer);
      if (active?.tip === tip) return;
      tip.showPopover();
      active = { button, tip };
      place();
    }
    tip.addEventListener('beforetoggle', e => {
      if (e.newState !== 'closed') return;
      clearTimeout(timer);
      pinned = false;
      if (active?.tip === tip) active = null;
    });
    info.addEventListener('pointerenter', e => {
      if (e.pointerType === 'mouse') show();
    });
    info.addEventListener('pointerleave', () => {
      // Leave a small bridge across the gap so the text can be hovered and selected.
      timer = setTimeout(() => {
        if (!pinned && !button.matches(':focus-visible')) tip.hidePopover();
      }, 180);
    });
    button.addEventListener('focus', () => {
      if (button.matches(':focus-visible')) show();
    });
    button.addEventListener('blur', () => tip.hidePopover());
    button.addEventListener('click', e => {
      e.preventDefault();
      if (pinned) tip.hidePopover();
      else {
        show();
        pinned = true;
      }
    });
  }
  // Native auto popovers handle outside clicks and Escape, including in a dialog.
  window.addEventListener('resize', place);
  document.addEventListener('scroll', e => {
    if (active && e.target !== active.tip) place();
  }, true);
})();
`;
