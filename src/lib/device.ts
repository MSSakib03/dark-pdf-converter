// What this device can handle. Browsers say little about memory, so these are estimates.

export const isPhone = () => typeof matchMedia !== "undefined" && matchMedia("(pointer: coarse)").matches && Math.min(screen.width, screen.height) < 1100;
const MB = 1024 * 1024;

/** File size from which a conversion may run out of memory here. */
export function largeFileLimit() {
  const gb = (navigator as { deviceMemory?: number }).deviceMemory; // Chromium only, at most 8
  if (isPhone()) return (gb !== undefined && gb >= 6 ? 60 : 30) * MB;
  return (gb !== undefined && gb <= 4 ? 80 : 150) * MB;
}
