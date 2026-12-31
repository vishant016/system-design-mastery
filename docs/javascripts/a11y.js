/* Small accessibility patches for theme markup. */
(function () {
  function patch() {
    // The search overlay is a dialog without an accessible name.
    var dlg = document.querySelector(".md-search[role='dialog']");
    if (dlg && !dlg.hasAttribute("aria-label")) dlg.setAttribute("aria-label", "Search");
    // Pages with the table of contents hidden keep a <label for="__toc"> with no target.
    Array.prototype.forEach.call(document.querySelectorAll("label[for]"), function (l) {
      if (!document.getElementById(l.htmlFor)) l.removeAttribute("for");
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", patch);
  else patch();
})();
