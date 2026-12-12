import { useCommandPalettePopupMount } from "~/commandPaletteStore";
import { render } from "../../test/render";

// Key handlers read the mount counter even while focus stays behind the popup.
// A bare data-command-palette element no longer signals that the palette is open.
function PalettePopup() {
  useCommandPalettePopupMount();
  return <div data-command-palette="true" />;
}

export function mountKeyCommandPalette() {
  return render(<PalettePopup />);
}
