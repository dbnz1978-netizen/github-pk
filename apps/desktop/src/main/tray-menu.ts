import type { MenuItemConstructorOptions } from "electron";

export function buildTrayMenuTemplate(
  showWindow: () => void,
  quit: () => void
): MenuItemConstructorOptions[] {
  return [
    { label: "Открыть GitHub PK", click: showWindow },
    { type: "separator" },
    { label: "Выход", click: quit }
  ];
}
