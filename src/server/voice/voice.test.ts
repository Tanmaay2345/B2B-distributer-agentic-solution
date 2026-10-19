import { ApiError } from "@google/genai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInterpreter, createSpeech } from "../container";
import type { GeminiClient } from "../extractors/gemini";
import { GeminiCommandInterpreter } from "./gemini-interpreter";
import { GNANI_STT_URL, GnaniSpeechToText } from "./gnani";
import { RuleBasedInterpreter } from "./offline";
import { InterpreterError, SpeechError, sniffAudio, type SpeechInput } from "./ports";

/** Voice adapter tests: fake network / fake client only — no Gnani or Gemini calls, no key needed. */
const FAKE_KEY = "fake-gnani-key-0000";
const INPUT: SpeechInput = { audio: new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]), mimeType: "audio/wav", language: "en-IN", requestId: "r-1" };
const CONTEXT = { retailers: ["Sharma General Store"], products: [{ name: "Fortune Oil 1L", retailer: "Sharma General Store" }] };

function fakeFetch(response: Response | Error) {
  return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
    if (response instanceof Error) throw response;
    return response;
  });
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

afterEach(() => vi.unstubAllEnvs());

describe("audio format detection", () => {
  it("recognises the formats Gnani accepts and flags WebM", () => {
    const b = (s: string, extra: number[] = []) => new Uint8Array([...Buffer.from(s, "latin1"), ...extra]);
    expect(sniffAudio(b("RIFF\0\0\0\0WAVE"))).toBe("audio/wav");
    expect(sniffAudio(b("OggS"))).toBe("audio/ogg");
    expect(sniffAudio(b("fLaC"))).toBe("audio/flac");
    expect(sniffAudio(b("\0\0\0\x20ftypM4A "))).toBe("audio/mp4");
    expect(sniffAudio(b("ID3"))).toBe("audio/mpeg");
    expect(sniffAudio(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]))).toBe("webm");
    expect(sniffAudio(new Uint8Array([1, 2, 3, 4]))).toBeNull();
  });
});

describe("Gnani speech-to-text adapter (documented REST contract)", () => {
  it("sends the documented multipart request and returns the transcript", async () => {
    const fetchFn = fakeFetch(json(200, { success: true, request_id: "g-1", timestamp: "20261019_090000.000", transcript: "change the maggi quantity to 5" }));
    const result = await new GnaniSpeechToText({ apiKey: FAKE_KEY, fetchFn: fetchFn as unknown as typeof fetch }).transcribe(INPUT);
    expect(result).toEqual({ transcript: "change the maggi quantity to 5", providerRequestId: "g-1" });
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe(GNANI_STT_URL);
    expect(init!.method).toBe("POST");
    expect((init!.headers as Record<string, string>)["X-API-Key-ID"]).toBe(FAKE_KEY);
    const form = init!.body as FormData;
    expect(form.get("language_code")).toBe("en-IN");
    expect(form.get("format")).toBe("transcribe");
    expect(form.get("audio_file")).toBeInstanceOf(Blob);
  });

  it("refuses to run without GNANI_API_KEY and makes no request", async () => {
    const fetchFn = fakeFetch(json(200, {}));
    await expect(new GnaniSpeechToText({ apiKey: "", fetchFn: fetchFn as unknown as typeof fetch }).transcribe(INPUT)).rejects.toMatchObject({ code: "NOT_CONFIGURED" });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.each([
    [401, "AUTH"],
    [403, "AUTH"],
    [429, "RATE_LIMITED"],
    [400, "INVALID_AUDIO"],
    [500, "UNAVAILABLE"],
    [503, "UNAVAILABLE"],
    [418, "FAILED"],
  ])("maps HTTP %i to %s without exposing the key", async (status, code) => {
    const fetchFn = fakeFetch(json(status, { detail: `bad key ${FAKE_KEY}` }));
    const err = await new GnaniSpeechToText({ apiKey: FAKE_KEY, fetchFn: fetchFn as unknown as typeof fetch }).transcribe(INPUT).catch((e) => e);
    expect(err).toBeInstanceOf(SpeechError);
    expect(err.code).toBe(code);
    expect(err.message).not.toContain(FAKE_KEY);
  });

  it.each([
    ["success:false", json(200, { success: false }), "FAILED"],
    ["empty transcript", json(200, { success: true, transcript: "   " }), "EMPTY_TRANSCRIPT"],
    ["non-JSON body", new Response("<html>", { status: 200 }), "FAILED"],
  ])("handles %s", async (_l, response, code) => {
    const err = await new GnaniSpeechToText({ apiKey: FAKE_KEY, fetchFn: fakeFetch(response) as unknown as typeof fetch }).transcribe(INPUT).catch((e) => e);
    expect(err.code).toBe(code);
  });

  it("maps network failures to UNAVAILABLE and redacts the key from logs", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const err = await new GnaniSpeechToText({ apiKey: FAKE_KEY, fetchFn: fakeFetch(new TypeError(`connect failed ${FAKE_KEY}`)) as unknown as typeof fetch }).transcribe(INPUT).catch((e) => e);
    expect(err.code).toBe("UNAVAILABLE");
    expect(JSON.stringify(log.mock.calls)).not.toContain(FAKE_KEY);
    log.mockRestore();
  });

  it("is never selected by default", () => {
    vi.stubEnv("SPEECH_PROVIDER", "");
    expect(createSpeech().provider).toBe("disabled");
    expect(createSpeech("gnani").provider).toBe("gnani");
    expect(() => createSpeech("whisper")).toThrow(/Unknown SPEECH_PROVIDER/);
  });
});

describe("rule-based interpreter (offline stand-in)", () => {
  const r = new RuleBasedInterpreter();
  it.each([
    ["Change the cooking oil quantity for Sharma Store to 12.", { action: "update_order_line", product: "cooking oil", retailer: "Sharma Store", field: "quantity", new_value: "12" }],
    ["please set the Maggi qty to twelve", { action: "update_order_line", product: "Maggi", field: "quantity", new_value: "12" }],
    ["change the tata salt rate for Gupta Kirana to 25", { action: "update_order_line", field: "selling_rate", new_value: "25" }],
    ["move Lux Soap from Sharma Traders to Gupta Kirana", { action: "move_order_line", product: "Lux Soap", retailer: "Sharma Traders", to_retailer: "Gupta Kirana" }],
    ["remove Lux Soap from Sharma Traders", { action: "remove_order_line", product: "Lux Soap", retailer: "Sharma Traders" }],
    ["add 5 box Lux Soap for Gupta Kirana", { action: "add_order_line", quantity: "5", unit: "box", product_name: "Lux Soap", retailer: "Gupta Kirana" }],
  ])("parses %j", async (text, expected) => {
    const out = await r.interpret(text, CONTEXT);
    expect(out.kind).toBe("action");
    if (out.kind === "action") expect(out.action).toMatchObject(expected);
  });

  it.each(["approve the order", "what is the total?", "create an invoice for Sharma", ""])("returns unsupported for %j", async (text) => {
    expect((await r.interpret(text, CONTEXT)).kind).toBe("unsupported");
  });

  it("is the default interpreter", () => {
    vi.stubEnv("COMMAND_INTERPRETER", "");
    expect(createInterpreter().provider).toBe("rules");
  });
});

describe("Gemini command interpreter (prepared; fake client only)", () => {
  const flat = (o: Record<string, unknown>) => ({
    status: "completed",
    output_text: JSON.stringify({ action: "update_order_line", retailer: null, product: null, field: null, new_value: null, to_retailer: null, product_name: null, quantity: null, unit: null, reason: null, ...o }),
  });
  const client = (result: unknown) => {
    const create = vi.fn(async (_p: Record<string, unknown>) => {
      if (result instanceof Error) throw result;
      return result as { status: string; output_text?: string };
    });
    return { client: { interactions: { create } } as GeminiClient, create };
  };

  it("maps a model answer onto the strict action allowlist and sends names only, never ids", async () => {
    const { client: c, create } = client(flat({ retailer: "Sharma Store", product: "cooking oil", field: "quantity", new_value: "12" }));
    const out = await new GeminiCommandInterpreter({ client: c }).interpret("Change the cooking oil quantity for Sharma Store to 12", CONTEXT);
    expect(out).toEqual({ kind: "action", action: { action: "update_order_line", retailer: "Sharma Store", product: "cooking oil", field: "quantity", new_value: "12", new_status: "present" } });
    const params = create.mock.calls[0][0] as Record<string, unknown>;
    expect(params.store).toBe(false);
    expect(JSON.stringify(params.input)).toContain("Sharma General Store");
    expect(JSON.stringify(params.input)).not.toMatch(/"id"/);
  });

  it("returns unsupported when the model says so or omits required details", async () => {
    expect((await new GeminiCommandInterpreter({ client: client(flat({ action: "unsupported", reason: "Not an edit" })).client }).interpret("hi", CONTEXT)).kind).toBe("unsupported");
    expect((await new GeminiCommandInterpreter({ client: client(flat({ product: "oil", field: null, new_value: "3" })).client }).interpret("x", CONTEXT)).kind).toBe("unsupported");
  });

  it.each([
    ["invalid JSON", { status: "completed", output_text: "not json" }],
    ["unknown action", { status: "completed", output_text: JSON.stringify({ action: "create_invoice" }) }],
    ["incomplete status", { status: "incomplete" }],
    ["rate limit", new ApiError({ status: 429, message: "quota" })],
    ["auth", new ApiError({ status: 401, message: "bad key" })],
  ])("raises InterpreterError on %s", async (_l, result) => {
    await expect(new GeminiCommandInterpreter({ client: client(result).client }).interpret("x", CONTEXT)).rejects.toBeInstanceOf(InterpreterError);
  });

  it("refuses to run without a key", async () => {
    await expect(new GeminiCommandInterpreter({ apiKey: "" }).interpret("x", CONTEXT)).rejects.toThrow(/GEMINI_API_KEY is not set/);
  });
});
