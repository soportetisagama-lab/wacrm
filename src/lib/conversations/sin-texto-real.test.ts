import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/flows/meta-send", () => ({ engineSendText: vi.fn() }));

import { esMensajeReal, esTextoSinContenido } from "./sin-texto-real";

describe("esTextoSinContenido", () => {
  it.each(["", "  ", "👍", "🙏🏻😊", "ok", "Gracias", "Excelente", "ok gracias"])(
    "%s no dice nada útil",
    (text) => {
      expect(esTextoSinContenido(text)).toBe(true);
    },
  );

  it.each(["Hola", "Buenas tardes", "quiero cotizar una mesa", "?", "precio"])(
    "%s es texto real",
    (text) => {
      expect(esTextoSinContenido(text)).toBe(false);
    },
  );
});

describe("esMensajeReal", () => {
  it("un sticker nunca es real", () => {
    expect(esMensajeReal({ content_type: "image", content_text: null, is_sticker: true })).toBe(false);
  });
  it("un emoji no es real; una pregunta sí", () => {
    expect(esMensajeReal({ content_type: "text", content_text: "😊" })).toBe(false);
    expect(esMensajeReal({ content_type: "text", content_text: "¿Tienen lavaderos?" })).toBe(true);
  });
  it("audio, foto y documento siguen la lógica normal", () => {
    expect(esMensajeReal({ content_type: "audio", content_text: null })).toBe(true);
    expect(esMensajeReal({ content_type: "image", content_text: null, is_sticker: false })).toBe(true);
    expect(esMensajeReal({ content_type: "document", content_text: null })).toBe(true);
  });
});
