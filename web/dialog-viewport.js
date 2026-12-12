const viewport = window.visualViewport;

if (viewport) {
  const style = document.documentElement.style;
  function updateViewport() {
    if (viewport.scale > 1.01 || viewport.height === 0 || viewport.width === 0) return;
    style.setProperty('--dialog-viewport-top', `${viewport.offsetTop}px`);
    style.setProperty('--dialog-viewport-left', `${viewport.offsetLeft}px`);
    style.setProperty('--dialog-viewport-height', `${viewport.height}px`);
    style.setProperty('--dialog-viewport-width', `${viewport.width}px`);
  }
  viewport.addEventListener('resize', updateViewport);
  viewport.addEventListener('scroll', updateViewport);
  updateViewport();
}
