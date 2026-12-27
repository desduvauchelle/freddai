import { describe, expect, it } from "vitest";
import { VOICE_CALL_SUFFIX, capSpoken, createSpokenStream, extractSpoken, hasSpokenBlock, renderSpoken, stripMarkdown, splitSpoken, stripVoiceCall } from "./voiceCallMarkup";
import { normalizeForSpeech } from "./speechNormalize";

describe("VOICE_CALL_SUFFIX wording", () => {
  it("scopes <spoken> to the final answer and forbids restating or announcing", () => {
    expect(VOICE_CALL_SUFFIX).not.toContain("For longer work");
    expect(VOICE_CALL_SUFFIX).toContain("Start your final answer with <spoken>");
    expect(VOICE_CALL_SUFFIX).toContain("Never repeat, quote or paraphrase what the user just said or asked");
    expect(VOICE_CALL_SUFFIX).not.toContain("Never restate or paraphrase the request");
    expect(VOICE_CALL_SUFFIX).toContain("never an announcement");
    expect(VOICE_CALL_SUFFIX).toContain("Never repeat or reword the spoken sentences after the tag");
    expect(VOICE_CALL_SUFFIX).toContain("write nothing after it");
    expect(VOICE_CALL_SUFFIX).toContain("After you act on any request, the whole reply is one short word or line");
    expect(VOICE_CALL_SUFFIX).toContain("“Okay, I’ve updated it.” (only for a change that is already finished)");
    expect(VOICE_CALL_SUFFIX).not.toContain("one or two short");
    expect(VOICE_CALL_SUFFIX).not.toContain("Skip canned acknowledgements");
    expect(VOICE_CALL_SUFFIX).toContain("Before you send, compare your draft with what the user just said");
  });
});

describe("stripVoiceCall", () => {
  it("removes the instruction block and flags the message", () => {
    expect(stripVoiceCall(`hello there${VOICE_CALL_SUFFIX}`)).toEqual({ text: "hello there", voice: true });
  });
  it("leaves ordinary messages alone", () => {
    expect(stripVoiceCall("hello")).toEqual({ text: "hello", voice: false });
  });
  it("drops an unterminated block", () => {
    expect(stripVoiceCall("hi\n\n<voice-call>Live voice")).toEqual({ text: "hi", voice: true });
  });
  it("drops several blocks and keeps the text between them", () => {
    expect(stripVoiceCall("a <voice-call>x</voice-call> b <voice-call>y</voice-call>").text).toBe("a b");
  });
  it("drops a tag that was cut part-way at the end of a truncated excerpt", () => {
    expect(stripVoiceCall("hello <voice-ca")).toEqual({ text: "hello", voice: true });
    expect(stripVoiceCall("hello <voice-ca…")).toEqual({ text: "hello", voice: true });
    expect(stripVoiceCall("hello <voice-call>Live voi…")).toEqual({ text: "hello", voice: true });
    expect(stripVoiceCall("hello <v").text).toBe("hello");
  });
  it("keeps unrelated angle brackets", () => {
    expect(stripVoiceCall("a < b and <video> tags")).toEqual({ text: "a < b and <video> tags", voice: false });
    expect(stripVoiceCall("ends with <")).toEqual({ text: "ends with <", voice: false });
  });
});

describe("renderSpoken", () => {
  it("turns the spoken block into a leading paragraph", () => {
    expect(renderSpoken("<spoken>Done, two files changed.</spoken>\n\nDetails here")).toBe("Done, two files changed.\n\nDetails here");
  });
  it("handles an open tag while streaming", () => {
    expect(renderSpoken("<spoken>Working on")).toBe("Working on");
  });
  it("handles a closed block with no detail yet", () => {
    expect(renderSpoken("<spoken>All good.</spoken>").trim()).toBe("All good.");
  });
  it("is a no-op without tags", () => {
    const text = "plain **markdown**";
    expect(renderSpoken(text)).toBe(text);
  });
});

describe("extractSpoken", () => {
  it("uses the spoken block", () => {
    expect(extractSpoken("<spoken>Fixed the bug. Tests pass.</spoken>\n\n```ts\ncode\n```")).toBe("Fixed the bug. Tests pass.");
  });
  it("falls back to the first two sentences with markdown stripped", () => {
    expect(extractSpoken("## Result\n\nI **fixed** the [bug](http://x.y). All tests pass! Extra detail.\n\n- a")).toBe("Result I fixed the bug. All tests pass!");
  });
  it("ignores code blocks in the fallback", () => {
    expect(extractSpoken("```\nrm -rf\n```\nDone.")).toBe("Done.");
  });
  it("caps long text at a sentence boundary", () => {
    const long = `${"Short sentence here. ".repeat(30)}`;
    const out = extractSpoken(`<spoken>${long}</spoken>`);
    expect(out.length).toBeLessThanOrEqual(300);
    expect(out.endsWith(".")).toBe(true);
  });
  it("returns nothing for an empty reply", () => {
    expect(extractSpoken("")).toBe("");
  });
});

describe("capSpoken", () => {
  it("falls back to a word boundary with an ellipsis when there is no sentence end", () => {
    const out = capSpoken("word ".repeat(100), 50);
    expect(out.length).toBeLessThanOrEqual(51);
    expect(out.endsWith("…")).toBe(true);
  });
});

describe("createSpokenStream", () => {
  const texts = (chunks: { text: string }[]) => chunks.map(c => c.text);
  const pairs = (chunks: { text: string; join: string }[]) => chunks.map(c => [c.text, c.join]);
  /** Feeds the full reply in steps of `step` characters; the last push is `done`. */
  const feed = (full: string, step: number, cap?: number) => {
    const s = createSpokenStream(cap);
    const out: { text: string; join: string; textTs: number }[] = [];
    for (let i = step; i < full.length + step; i += step) {
      const end = Math.min(i, full.length);
      out.push(...s.push(full.slice(0, end), false, i));
    }
    out.push(...s.push(full, true, full.length + 1));
    return out;
  };
  const run = (chunks: string[], done = true) => {
    const s = createSpokenStream();
    const out: { text: string; join: string }[] = [];
    let text = "";
    chunks.forEach((c, i) => { text += c; out.push(...s.push(text, done && i === chunks.length - 1)); });
    return out;
  };

  it("emits a sentence only once it is complete, never partial text", () => {
    const s = createSpokenStream();
    expect(s.push("<spoken>All gre", false)).toEqual([]);
    expect(s.push("<spoken>All green.", false)).toEqual([]);
    expect(texts(s.push("<spoken>All green. Two fi", false))).toEqual(["All green."]);
    expect(s.push("<spoken>All green. Two files changed", false)).toEqual([]);
    expect(texts(s.push("<spoken>All green. Two files changed. </spoken>\n\nDetails", false))).toEqual(["Two files changed."]);
    expect(s.push("<spoken>All green. Two files changed. </spoken>\n\nDetails more", true)).toEqual([]);
  });
  it("emits whole sentences with join sentence after the first chunk", () => {
    expect(pairs(run(["<spoken>The build is green now. Two files changed in total. Nothing else broke.</spoken>"]))).toEqual([
      ["The build is green now.", "sentence"], ["Two files changed in total.", "sentence"], ["Nothing else broke.", "sentence"],
    ]);
  });
  it("cuts the first chunk at a comma once the next word has started, then the rest as a clause chunk", () => {
    const s = createSpokenStream();
    expect(s.push("<spoken>I fixed the failing test,", false)).toEqual([]);
    expect(s.push("<spoken>I fixed the failing test, ", false)).toEqual([]);
    expect(pairs(s.push("<spoken>I fixed the failing test, and", false))).toEqual([["I fixed the failing test,", "sentence"]]);
    expect(s.push("<spoken>I fixed the failing test, and the rest passes", false)).toEqual([]);
    expect(pairs(s.push("<spoken>I fixed the failing test, and the rest passes now. Next one is here.", false))).toEqual([["and the rest passes now.", "clause"]]);
    expect(pairs(s.push("<spoken>I fixed the failing test, and the rest passes now. Next one is here.</spoken>", false))).toEqual([["Next one is here.", "sentence"]]);
  });
  it("cuts before a conjunction only with 3+ words on each side", () => {
    expect(pairs(run(["<spoken>The server restarted cleanly but the cache stayed cold for minutes.</spoken>"]))).toEqual([
      ["The server restarted cleanly", "sentence"], ["but the cache stayed cold for minutes.", "clause"],
    ]);
    // Only two words before "and": no cut.
    expect(pairs(run(["<spoken>Tests and linting both pass right now.</spoken>"]))).toEqual([["Tests and linting both pass right now.", "sentence"]]);
    // Only two words after "but" in the sentence: no cut.
    expect(pairs(run(["<spoken>The server restarted cleanly but stayed cold.</spoken>"]))).toEqual([["The server restarted cleanly but stayed cold.", "sentence"]]);
  });
  it("waits for 3 words after a conjunction, and for the word after a comma", () => {
    const s = createSpokenStream();
    expect(s.push("<spoken>The server restarted cleanly but the cache", false)).toEqual([]);
    expect(texts(s.push("<spoken>The server restarted cleanly but the cache stayed", false))).toEqual(["The server restarted cleanly"]);
  });
  it("never cuts inside numbers, abbreviations or urls", () => {
    expect(texts(run(["<spoken>It costs $1,200 and 3.5 GB of disk, which is fine.</spoken>"]))).toEqual(["It costs $1,200", "and 3.5 GB of disk, which is fine."]);
    expect(texts(run(["<spoken>See https://example.com/a,b:c now please.</spoken>"]))).toEqual(["See link now please."]);
    expect(texts(run(["<spoken>Use tools e.g., hammers. Dr. Smith agrees completely.</spoken>"]))).toEqual(["Use tools for example, hammers.", "Dr. Smith agrees completely."]);
  });
  it("a first sentence under 3 words before its comma is not cut; the comma after 3+ words is", () => {
    expect(pairs(run(["<spoken>Yes, that works fine for me today.</spoken>"]))).toEqual([["Yes, that works fine for me today.", "sentence"]]);
  });
  it("emits the whole sentence when the terminator arrives before any boundary", () => {
    expect(pairs(run(["<spoken>All checks passed on main.</spoken>"]))).toEqual([["All checks passed on main.", "sentence"]]);
  });
  it("cuts after the 8th word when 12 words show no boundary", () => {
    const s = createSpokenStream();
    const eleven = "<spoken>one two three four five six seven eight nine ten eleven";
    expect(s.push(`${eleven} `, false)).toEqual([]);
    expect(s.push(`${eleven} twelve`, false)).toEqual([]); // 12th word still being typed
    expect(pairs(s.push(`${eleven} twelve thirteen`, false))).toEqual([["one two three four five six seven eight", "sentence"]]);
    expect(pairs(s.push(`${eleven} twelve thirteen fourteen.`, false))).toEqual([]);
    expect(pairs(s.push(`${eleven} twelve thirteen fourteen. `, false))).toEqual([["nine ten eleven twelve thirteen fourteen.", "clause"]]);
  });
  it("prefers a boundary inside the first 12 words over the 8th-word cut", () => {
    expect(texts(run(["<spoken>one two three four five six seven eight nine ten eleven, twelve thirteen fourteen.</spoken>"]))).toEqual([
      "one two three four five six seven eight nine ten eleven,", "twelve thirteen fourteen.",
    ]);
  });
  it("merges a too-short remainder or sentence into what follows", () => {
    expect(pairs(run(["<spoken>I fixed the failing test, nice. Everything else is fine now.</spoken>"]))).toEqual([
      ["I fixed the failing test,", "sentence"], ["nice. Everything else is fine now.", "clause"],
    ]);
    expect(pairs(run(["<spoken>Sure. Let me check the file.</spoken>"]))).toEqual([["Sure.", "sentence"], ["Let me check the file.", "sentence"]]);
  });
  it("releases short direct answers as soon as their sentence boundary arrives", () => {
    for (const answer of ["Tomorrow.", "Three weeks.", "At noon."]) {
      const stream = createSpokenStream();
      expect(stream.push(`<spoken>${answer} `, false, 100)).toMatchObject([{ text: answer, textTs: 100 }]);
      expect(stream.push(`<spoken>${answer} </spoken>`, true, 2100)).toEqual([]);
    }
  });
  it("omits the canned opener across consecutive replies and split stream updates", () => {
    for (const answer of ["Tomorrow.", "Friday instead.", "Three copies."]) {
      const tagged = `<spoken>On it. ${answer}</spoken>`;
      expect(texts(feed(tagged, 1))).toEqual([answer]);
      expect(extractSpoken(tagged)).toBe(answer);
    }
  });
  it("emits a short utterance whole on done", () => {
    expect(pairs(run(["<spoken>Done.</spoken>"]))).toEqual([["Done.", "sentence"]]);
    expect(pairs(run(["<spoken>Two files changed in total. Done"], true))).toEqual([["Two files changed in total.", "sentence"], ["Done", "sentence"]]);
  });
  it("handles a tag split across updates and text before the tag", () => {
    expect(texts(run(["Sure.\n<spo", "ken>Hello there my friend. How ", "are you doing?</spo", "ken>rest"]))).toEqual(["Hello there my friend.", "How are you doing?"]);
  });
  it("flushes the remainder on done without a closing tag", () => {
    expect(texts(run(["<spoken>First one is here. And the rest"], true))).toEqual(["First one is here.", "And the rest"]);
  });
  it("emits nothing without a spoken block, even when done", () => {
    expect(run(["Just a plain reply. With sentences."])).toEqual([]);
    expect(run(["<spo"])).toEqual([]);
  });
  it("strips markdown and never emits empty strings", () => {
    expect(texts(run(["<spoken>**Done** with `code` here. ... ! Next one is good.</spoken>"]))).toEqual(["Done with code here.", "Next one is good."]);
    expect(run(["<spoken>  </spoken>"])).toEqual([]);
  });
  it("does not split decimals or abbreviations", () => {
    expect(texts(run(["<spoken>Version 3.5 is out today. Dr. Smith agrees with it.</spoken>"]))).toEqual(["Version 3.5 is out today.", "Dr. Smith agrees with it."]);
  });
  it("waits for whitespace after a terminator mid-stream", () => {
    const s = createSpokenStream();
    expect(s.push("<spoken>It is 3.", false)).toEqual([]);
    expect(texts(s.push("<spoken>It is 3.5 now. ", false))).toEqual(["It is 3.5 now."]);
  });
  it("respects the 300 character cap in total and never re-emits", () => {
    const sentence = "This is a fairly long sentence of about fifty chars.";
    const out = run([`<spoken>${Array(10).fill(sentence).join(" ")}</spoken>`]);
    expect(texts(out).join(" ").length).toBeLessThanOrEqual(300);
    expect(out.length).toBeGreaterThan(3);
    const s = createSpokenStream();
    expect(texts(s.push("<spoken>One two three. Four", false))).toEqual(["One two three."]);
    expect(texts(s.push("<spoken>One two three. Four five six. ", false))).toEqual(["Four five six."]);
    expect(s.push("<spoken>One two three. Four five six. ", false)).toEqual([]);
  });
  it("ignores text that shrinks or changes before the emitted point", () => {
    const s = createSpokenStream();
    expect(texts(s.push("<spoken>Alpha beta gamma. Delta epsilon zeta. ", false))).toEqual(["Alpha beta gamma.", "Delta epsilon zeta."]);
    expect(s.push("<spoken>Al", false)).toEqual([]);
    expect(s.push("<spoken>Alpha beta gamma. Delta epsilon zeta. Eta", false)).toEqual([]);
    expect(texts(s.push("<spoken>Alpha beta gamma. Delta epsilon zeta. Eta theta iota. ", false))).toEqual(["Eta theta iota."]);
  });
  it("normalises speech: urls, ids, paths, emoji and arrows", () => {
    expect(texts(run(["<spoken>Open https://x.dev/a now → check /Users/me/app/main.ts please ✅.</spoken>"]))).toEqual(["Open link now to check main.ts please."]);
  });
  it("stamps each chunk with when its text first became visible", () => {
    const s = createSpokenStream();
    s.push("<spoken>I fixed the", false, 1000);
    const first = s.push("<spoken>I fixed the failing test, and the", false, 1350);
    expect(first).toEqual([{ text: "I fixed the failing test,", join: "sentence", textTs: 1000 }]);
    const second = s.push("<spoken>I fixed the failing test, and the rest passes now. ", false, 1700);
    expect(second).toEqual([{ text: "and the rest passes now.", join: "clause", textTs: 1350 }]);
  });

  const FIXTURES = [
    "<spoken>I looked at the failing build, and it turns out the cache was stale. Cleared it and reran everything. All green now.</spoken>\n\nDetails below.",
    "<spoken>Good news: the migration finished without errors, but two rows were skipped because of invalid dates, which I listed below for you.</spoken>",
    "<spoken>Here is the short version of what happened over the last few hours while you were away from the keyboard working on other things.</spoken>",
    "<spoken>It costs $1,200 per year, roughly 3.5 times more than before, e.g. for the pro tier. Dr. Smith said so yesterday.</spoken>",
    "<spoken>**Done.** I merged the branch, then deleted `old-feature` and pushed — everything is live. Want the release notes?</spoken>",
    "<spoken>Yes. No. Maybe so, but not today. Okay then, see you tomorrow morning.</spoken>",
    "<spoken>Wait... what? That was unexpected, although I suppose it makes sense given the logs from earlier today.</spoken>",
  ];
  const wordsOf = (chunks: { text: string }[]) => chunks.map(c => c.text).join(" ").replace(/\s+/g, " ").trim();
  const expectedWords = (fixture: string) => {
    const spoken = /<spoken>([\s\S]*?)<\/spoken>/.exec(fixture)![1];
    return normalizeForSpeech(stripMarkdown(spoken));
  };
  it.each(FIXTURES.map((f, i) => [i, f] as const))("fixture %i: same chunks char-by-char, in 20-char steps and in one push; every word exactly once", (_i, fixture) => {
    const byChar = feed(fixture, 1);
    const by20 = feed(fixture, 20);
    const bulk = feed(fixture, fixture.length + 5);
    expect(pairs(by20)).toEqual(pairs(byChar));
    expect(pairs(bulk)).toEqual(pairs(byChar));
    expect(wordsOf(byChar)).toBe(expectedWords(fixture));
    for (const chunk of byChar) expect(chunk.text.trim()).toBe(chunk.text);
    // Interior chunks keep the normal three-word minimum.
    byChar.slice(1, -1).forEach(c => expect(c.text.split(/\s+/).filter(w => /[\p{L}\p{N}]/u.test(w)).length).toBeGreaterThanOrEqual(3));
  });
  it("the first chunk of a long reply appears long before the first sentence ends", () => {
    const fixture = FIXTURES[1];
    const s = createSpokenStream();
    let firstAt = -1;
    for (let i = 1; i <= fixture.length && firstAt < 0; i++) if (s.push(fixture.slice(0, i), false).length) firstAt = i;
    expect(firstAt).toBeGreaterThan(0);
    expect(firstAt).toBeLessThan(fixture.indexOf("because"));
  });
});

describe("splitSpoken", () => {
  it("separates the spoken part from the detail", () => {
    expect(splitSpoken("<spoken>It works.</spoken>\n\nDetail")).toEqual([{ spoken: true, text: "It works." }, { spoken: false, text: "Detail" }]);
    expect(splitSpoken("Plain a < b")).toEqual([{ spoken: false, text: "Plain a < b" }]);
  });
  it("handles a tag that is open or still arriving", () => {
    expect(splitSpoken("<spoken>It wor")).toEqual([{ spoken: true, text: "It wor" }]);
    expect(splitSpoken("<spoken>It works.</spo")).toEqual([{ spoken: true, text: "It works." }]);
    expect(splitSpoken("<spok")).toEqual([]);
  });
});

describe("spoken tags mentioned in code", () => {
  const QUOTED = [
    "It has an incremental `<spoken>` extractor. More text.",
    "Use `<spoken>Hi</spoken>` for that. More text.",
    "Double ``a ` <spoken> b`` run. More text.",
    "```xml\n<spoken>Hi there friend.</spoken>\n```\nMore text.",
    "~~~\n<spoken>Hi there friend.\n~~~\nMore text.",
    "- ```\n  <spoken>Hi there friend.\n  ```\nMore text.",
    "A stray <spo in the middle. More text.",
  ];
  it.each(QUOTED)("never opens a block at any point of the stream: %s", text => {
    const s = createSpokenStream();
    for (let i = 1; i <= text.length; i++) {
      expect(s.push(text.slice(0, i), false)).toEqual([]);
      expect(splitSpoken(text.slice(0, i)).some(p => p.spoken)).toBe(false);
    }
    expect(splitSpoken(text)).toEqual([{ spoken: false, text }]);
    expect(renderSpoken(text)).toBe(text);
    expect(hasSpokenBlock(text)).toBe(false);
  });
  it.each(QUOTED)("a real block before it is the only spoken part: %s", text => {
    expect(splitSpoken(`<spoken>Yes.</spoken>\n\n${text}`)).toEqual([{ spoken: true, text: "Yes." }, { spoken: false, text }]);
    expect(renderSpoken(`<spoken>Yes.</spoken>\n\n${text}`)).toBe(`Yes.\n\n${text}`);
  });
  it("still finds a real block after code, and code inside a real block does not hide its closing tag", () => {
    expect(splitSpoken("Ran `x`.\n\n<spoken>Done.</spoken>")).toEqual([{ spoken: false, text: "Ran `x`." }, { spoken: true, text: "Done." }]);
    for (const inner of ["Run `x`", "Press the ` key.", "The `</spoken>` tag ends it."]) {
      expect(splitSpoken(`<spoken>${inner}</spoken> Detail`)).toEqual([{ spoken: true, text: inner }, { spoken: false, text: "Detail" }]);
    }
  });
  it("holds back a partial tag at the end of the stream and drops a stray closing tag", () => {
    expect(renderSpoken("Hello <spo")).toBe("Hello ");
    expect(splitSpoken("Hello <spo")).toEqual([{ spoken: false, text: "Hello " }]);
    expect(splitSpoken("Plain.</spoken> More.")).toEqual([{ spoken: false, text: "Plain. More." }]);
  });
});

describe("a reply that is only a short line", () => {
  it.each(["On it.", "Sent.", "Launched.", "Okay, I've updated it."])("is read aloud once: %s", line => {
    const text = `<spoken>${line}</spoken>\n\n[Thread](freddai://thread/t1)`;
    const s = createSpokenStream();
    const said: string[] = [];
    for (let i = 1; i <= text.length; i++) said.push(...s.push(text.slice(0, i), i === text.length).map(c => c.text));
    expect(said.join(" ")).toBe(line);
    expect(extractSpoken(text)).toBe(line);
  });
  it("still skips an \"On it.\" that only opens a longer reply", () => {
    const text = "<spoken>On it. The build is green now.</spoken>";
    const s = createSpokenStream();
    const said: string[] = [];
    for (let i = 1; i <= text.length; i++) said.push(...s.push(text.slice(0, i), i === text.length).map(c => c.text));
    expect(said.join(" ")).toBe("The build is green now.");
  });
});

describe("text that repeats the spoken block", () => {
  const LINE = "Okay, I've updated it.";
  const say = (body: string) => `<spoken>${LINE}</spoken>${body}`;
  const bubble = { spoken: true, text: LINE };
  it.each([
    ["nothing after it", ""],
    ["the same sentence", `\n\n${LINE}`],
    ["the same sentence on the same line", ` ${LINE}`],
    ["other quotes, case and emphasis", "\n\n**okay, I’ve updated it**"],
  ])("shows the line once: %s", (_name, body) => {
    expect(splitSpoken(say(body))).toEqual([bubble]);
    expect(renderSpoken(say(body)).trim()).toBe(LINE);
  });
  it.each([
    ["different detail", "\n\nThe file is `a.ts`.", "The file is `a.ts`."],
    ["repeat, then detail", `\n\n${LINE}\n\n- one\n- two`, "- one\n- two"],
    ["repeat and detail in one paragraph", `\n\n${LINE} The file is a.ts.`, "The file is a.ts."],
    ["repeat after the detail", `\n\nThe file is a.ts.\n\n${LINE}`, "The file is a.ts."],
  ])("shows the line once and the detail once: %s", (_name, body, detail) => {
    expect(splitSpoken(say(body))).toEqual([bubble, { spoken: false, text: detail }]);
    expect(renderSpoken(say(body)).trim()).toBe(`${LINE}\n\n${detail}`);
  });
  it.each([
    "Okay, I've updated it in the config.",
    "Okay, I've updated",
    "- Okay, I've updated it.",
    "[Okay, I've updated it.](https://example.com)",
    "```\nOkay, I've updated it.\n```",
    "Log:\n\n```\na\n\nOkay, I've updated it.\n\nb\n```",
    "**Okay, I've updated it. Restart now.**",
  ])("keeps text that is not a plain repeat: %s", body => {
    expect(splitSpoken(say(`\n\n${body}`))).toEqual([bubble, { spoken: false, text: body }]);
  });
  it("never flashes the repeat while it streams, and still streams the detail", () => {
    const text = say(`\n\n${LINE}\n\nThe file is a.ts.`);
    for (let i = "<spoken>".length; i <= text.length; i++) {
      const body = splitSpoken(text.slice(0, i), true).filter(p => !p.spoken).map(p => p.text).join("");
      expect("The file is a.ts.".startsWith(body)).toBe(true);
    }
    expect(splitSpoken(text, true)).toEqual([bubble, { spoken: false, text: "The file is a.ts." }]);
  });
  it("does not change what is read aloud", () => {
    const s = createSpokenStream();
    expect(s.push(say(`\n\n${LINE}`), true).map(c => c.text).join(" ")).toBe(LINE);
    expect(extractSpoken(say(`\n\n${LINE}`))).toBe(LINE);
  });
});
