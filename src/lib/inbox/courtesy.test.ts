import { describe, expect, it } from "vitest";
import { isCourtesyMessage } from "./courtesy";

describe("isCourtesyMessage", () => {
  it.each(["Ok", "ok.", "Gracias", "Muchas gracias 🙏", "Ok, muchísimas gracias!", "Ya, gracias", "👍"])(
    "%s needs no answer",
    (text) => expect(isCourtesyMessage(text)).toBe(true),
  );
  it.each([
    "Precio", "Sí, gracias", "Ok?", "👍?", "Gracias, ¿y el precio?", "Ya, gracias no cuento con el presupuesto",
    "960928842", "ya", "😡", "", null,
  ])("%s still counts", (text) => expect(isCourtesyMessage(text)).toBe(false));
});
