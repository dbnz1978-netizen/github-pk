import { describe, expect, it, vi } from "vitest";
import { buildTrayMenuTemplate } from "../src/main/tray-menu.js";

describe("tray menu", () => {
  it("provides the show and exit commands with the expected labels", () => {
    const showWindow = vi.fn();
    const quit = vi.fn();
    const template = buildTrayMenuTemplate(showWindow, quit);

    expect(template.map(item => item.label ?? item.type)).toEqual([
      "Открыть GitHub PK", "separator", "Выход"
    ]);

    (template[0].click as () => void)();
    (template[2].click as () => void)();
    expect(showWindow).toHaveBeenCalledOnce();
    expect(quit).toHaveBeenCalledOnce();
  });
});
