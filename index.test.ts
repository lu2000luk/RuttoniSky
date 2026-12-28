// @ts-nocheck
import { beforeEach, expect, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";

process.env.GROQ_API_KEY = "test";
// The Groq SDK keeps the fetch it finds when it loads, so install the mock first.
let mock;
globalThis.fetch = (...args) => mock(...args);
const { askAI, getMemories, saveMemory } = await import("./index.ts");

const json = (data, status = 200) => Response.json(data, { status });
const say = (message) => json({ choices: [{ message }] });
const call = (name, args) => ({
  id: name,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});

beforeEach(() => {
  process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), "ruttoni-")));
  process.env.hackclub_api_key = "test";
});

function mockFetch(onChat, { nsfw = false, found = "found" } = {}) {
  const chats = [];
  mock = async (input, init) => {
    const url = String(input?.url ?? input);
    if (url.includes("arctic-shift")) return json({ error: "down" }, 500);
    if (url.includes("pullpush")) {
      const post = (n) => ({
        title: "title " + n,
        over_18: nsfw,
        selftext: "",
        gallery_data: { items: [{ media_id: "a" }, { media_id: "b" }] },
        media_metadata: {
          a: { p: [{ u: "https://img/a" }] },
          b: { p: [{ u: "https://img/b" }] },
        },
      });
      return json({ data: [post(1), post(2), post(3)] });
    }
    if (url.startsWith("https://img/"))
      return new Response("x", { headers: { "content-type": "image/png" } });
    if (url.endsWith("/exa/search"))
      return json({ results: [{ title: found, url: "u", text: "t" }] });
    const body = JSON.parse(init.body);
    if (url.endsWith("/moderations"))
      return json({
        results: [
          {
            categories: {
              harassment: body.input.includes("insult"),
              hate: body.input.includes("racism"),
              violence: body.input.includes("violence"),
            },
          },
        ],
      });
    chats.push({ url, body });
    return onChat(url, body, chats.length);
  };
  return chats;
}

test("keeps only the newest 80 memories", () => {
  for (let i = 1; i <= 81; i++) saveMemory("opinion " + i);
  expect(getMemories()).toHaveLength(80);
  expect(getMemories()[0]).toBe("opinion 2");
});

test("Hack Club runs tools and gets at most 4 images", async () => {
  const chats = mockFetch((url, body, n) =>
    n === 1
      ? say({
          content: null,
          tool_calls: [
            call("dice", { sides: 2 }),
            call("save_memory", { opinion: "cats win" }),
            call("search", { query: "cats" }),
          ],
        })
      : say({ content: "cats rule" }),
  );
  expect(await askAI("none")).toBe("cats rule");
  expect(getMemories()).toEqual(["cats win"]);
  const [, user, , dice, , search] = chats[1].body.messages;
  expect(user.content.filter((c) => c.type === "image_url")).toHaveLength(4);
  expect(user.content[0].text).toContain("title 3");
  expect(JSON.stringify(user.content)).not.toMatch(/reddit/i);
  expect(dice.content).toMatch(/^Rolled [12]\./);
  expect(search.content).toContain("found");
});

test("falls back to Groq with text only, no search, and saved memories", async () => {
  saveMemory("dogs win");
  const chats = mockFetch((url) =>
    url.includes("hackclub")
      ? json({ error: "limit" }, 402)
      : say({ content: "<think>hm</think>groq here" }),
  );
  expect(await askAI("none")).toBe("groq here");
  const { url, body } = chats.at(-1);
  expect(url).toContain("groq.com");
  expect(body.tools.map((t) => t.function.name)).toEqual(["dice", "save_memory"]);
  expect(body.messages[1].content).toContain("dogs win");
});

test("harmful content skips Hack Club, plain insults do not", async () => {
  const chats = mockFetch(() => say({ content: "ok" }));
  await askAI("an insult");
  await askAI("some racism");
  saveMemory("racism");
  await askAI("none");
  expect(chats.map((c) => c.url.includes("hackclub"))).toEqual([true, false, false]);
});

test("violence and NSFW posts skip Hack Club", async () => {
  const violent = mockFetch(() => say({ content: "ok" }));
  await askAI("some violence");
  expect(violent.map((c) => c.url.includes("hackclub"))).toEqual([false]);

  const nsfw = mockFetch(() => say({ content: "ok" }), { nsfw: true });
  await askAI("none");
  expect(nsfw.map((c) => c.url.includes("hackclub"))).toEqual([false]);
});

test("harmful search results never reach the model", async () => {
  const chats = mockFetch(
    (url, body, n) =>
      n === 1
        ? say({ content: null, tool_calls: [call("search", { query: "x" })] })
        : say({ content: "ok" }),
    { found: "racism" },
  );
  await askAI("none");
  expect(chats[1].body.messages.at(-1).content).toBe("Error: Harmful content: hate");
});
