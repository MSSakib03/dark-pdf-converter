// "Save as PDF" through the browser's own print dialog: the only way to a PDF that keeps every script
// (Bengali, Arabic) without sending the document anywhere.

/** Print a whole HTML document from a hidden frame. Scripts in it do not run. */
export function printHtml(html: string) {
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-same-origin allow-modals");
  frame.setAttribute("aria-hidden", "true");
  frame.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden";
  frame.srcdoc = html;
  frame.onload = () => {
    const w = frame.contentWindow;
    if (!w) { frame.remove(); return; }
    w.addEventListener("afterprint", () => setTimeout(() => frame.remove(), 500));
    setTimeout(() => { w.focus(); w.print(); }, 250); // fonts and pictures settle first
    setTimeout(() => frame.remove(), 10 * 60_000); // browsers without afterprint
  };
  document.body.appendChild(frame);
}

/** Rules that make a printed page keep its background colours, edge to edge. */
export const PRINT_CSS = "*{-webkit-print-color-adjust:exact !important;print-color-adjust:exact !important}";
