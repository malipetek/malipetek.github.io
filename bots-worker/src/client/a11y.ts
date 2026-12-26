/** The template's two static live regions (index.html) get the announcements. */
export function announce(message: string): void {
  const el = document.getElementById("a11y-polite");
  if (!el) return;
  // Clear first so a repeated message is announced again.
  el.textContent = "";
  window.setTimeout(() => {
    el.textContent = message;
  }, 30);
}
