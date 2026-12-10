import { expect, it } from "vitest";
import { OLLAMA_MISSING, OPENROUTER_KEY_MISSING, pickScoutModel } from "./pick-scout-model";

const claude = { id: "c", provider: "claude" };
const ollama = { id: "o", provider: "ollama" };
const router = { id: "r", provider: "openrouter" };

it("openrouter model wins over the local model and picks the openrouter account", () => {
  expect(pickScoutModel({ openrouterModel: " vendor/m ", suggestionModel: "llama" }, [claude, ollama, router])).toEqual({ account: router, model: "vendor/m" });
});
it("openrouter model without an openrouter account fails, with no fallback", () => {
  expect(pickScoutModel({ openrouterModel: "vendor/m", suggestionModel: "llama" }, [claude, ollama])).toEqual({ error: OPENROUTER_KEY_MISSING });
  expect(pickScoutModel({ openrouterModel: "vendor/m" }, undefined)).toEqual({ error: OPENROUTER_KEY_MISSING });
});
it("local model keeps the Ollama behaviour", () => {
  expect(pickScoutModel({ suggestionModel: "llama" }, [claude, ollama])).toEqual({ account: ollama, model: "llama" });
  expect(pickScoutModel({ suggestionModel: "llama" }, [claude])).toEqual({ error: OLLAMA_MISSING });
});
it("no model set uses the first account; blank models count as unset", () => {
  expect(pickScoutModel(undefined, [claude, router])).toEqual({ account: claude });
  expect(pickScoutModel({ openrouterModel: "  ", suggestionModel: "" }, [claude])).toEqual({ account: claude });
  expect(pickScoutModel({}, [])).toEqual({ account: undefined });
});
