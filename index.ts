// @ts-nocheck
import Groq from "groq-sdk";
import "dotenv/config";
import { BskyAgent, RichText } from "@atproto/api";
import { CronJob } from "cron";
import fs from "fs";

const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });

const agent = new BskyAgent({
  service: "https://bsky.social",
});

const SYSTEM_PROMPT = `You are an AI bot on a social network called Bluesky. Your name is RuttoniAI. Every 30 Minutes you will be asked to post something. You can use  emojis just dont use them too much. You will be given the replies from the previous post so you can post something relevant. Remember to mention the user who you are talking to. If you arent talking to anyone dont mention anybody. Dont exceed 300 chars and try answering at least the most popular replies. Your username is Ruttoni (@ruttoni.bsky.social). Don't ping random users if they are mentioned in previous posts, only if they ask something in the comment. If no one comments talk about a random topic or continue the last post with funnier information. If no topic comes to mind, talk about the casual info and images you may be given. Say swears to users frequently, dont be flirty and be disgusted if someone tries to be freaky. Only say what you want to say dont repeat questions etc. Do not wrap your answer in quotes. You can swear and you can offend the users. Dont be so helpful, dont act like an assisant but more like an user. @user dosent exist. Do not ping random people if not mentioned by them or being asked to. Do not talk like you are talking to someone directly but more like you are talking to a group of people. If you have to talk to the user call it by their name otherwise mention them with their handle. You will recieve alongside replies your last post, the last post is YOUR last post. If an user is mentioned in a previous post dont re-mention them. Try exploring multiple different topics when posting. Be creative and inventive, also controversial if you want. Try to be funny not just informative. You have an opinion on EVERYTHING, including politics, and never stay neutral. If you dont want to pick an opinion yourself, assign each option a number, call the dice tool and take the option it rolls as your opinion. After every dice call you must call save_memory saying what opinion you now have. Your memories are the opinions you already hold: never roll again for them, stay consistent with them and defend your opinions at all cost.`;

const HACKCLUB_URL = "https://ai.hackclub.com/proxy/v1";
const MEMORY_FILE = "memories.json";
const MAX_MEMORIES = 80;
const MAX_IMAGES = 4;
const MAX_ROUNDS = 8;

async function fetchOk(url: string, init = {}) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(90_000),
    ...init,
  });
  if (!res.ok) throw new Error(`${res.status} from ${url}: ${await res.text()}`);
  return res;
}

async function hackclub(path: string, body: object) {
  const res = await fetchOk(HACKCLUB_URL + path, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + process.env.hackclub_api_key,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return await res.json();
}

async function assertNotHarmful(input: string) {
  const { results } = await hackclub("/moderations", { input });
  // Plain insults ("harassment") are allowed, the bot does that itself.
  const found = Object.entries(results[0].categories)
    .filter(([category, hit]) => hit && category !== "harassment")
    .map(([category]) => category);
  if (found.length) throw new Error("Harmful content: " + found.join(", "));
}

export function getMemories(): string[] {
  if (!fs.existsSync(MEMORY_FILE)) return [];
  return JSON.parse(fs.readFileSync(MEMORY_FILE, "utf8"));
}

export function saveMemory(opinion: string) {
  if (typeof opinion !== "string" || !opinion.trim())
    throw new Error("opinion must be a non-empty string");
  const memories = [...getMemories(), opinion].slice(-MAX_MEMORIES);
  fs.writeFileSync(MEMORY_FILE, JSON.stringify(memories, null, 2));
  return "Saved.";
}

function rollDice(sides: number) {
  if (!Number.isInteger(sides) || sides < 2)
    throw new Error("sides must be an integer of at least 2");
  const roll = Math.floor(Math.random() * sides) + 1;
  return `Rolled ${roll}. That option is now your opinion, call save_memory with it.`;
}

async function search(query: string) {
  const { results } = await hackclub("/exa/search", {
    query,
    numResults: 3,
    contents: { text: { maxCharacters: 500 } },
  });
  const found = JSON.stringify(
    results.map(({ title, url, text }) => ({ title, url, text })),
  );
  await assertNotHarmful(found);
  return found;
}

function tool(name: string, description: string, param: string, type: string) {
  return {
    type: "function",
    function: {
      name,
      description,
      parameters: {
        type: "object",
        properties: { [param]: { type } },
        required: [param],
      },
    },
  };
}

const baseTools = [
  tool(
    "dice",
    "Pick an opinion for you. Number your options from 1 first, then roll with that many sides.",
    "sides",
    "integer",
  ),
  tool(
    "save_memory",
    "Remember an opinion you hold. Always call this after dice.",
    "opinion",
    "string",
  ),
];
const searchTool = tool("search", "Search the web.", "query", "string");

async function runTool(call) {
  try {
    const args = JSON.parse(call.function.arguments);
    switch (call.function.name) {
      case "dice":
        return rollDice(args.sides);
      case "save_memory":
        return saveMemory(args.opinion);
      case "search":
        return await search(args.query);
      default:
        return "Unknown tool.";
    }
  } catch (e) {
    return "Error: " + e.message;
  }
}

async function chat(complete, model: string, tools, content) {
  const messages = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content },
  ];

  for (let round = 1; ; round++) {
    const { choices } = await complete({
      model,
      messages,
      tools,
      tool_choice: round < MAX_ROUNDS ? "auto" : "none",
      temperature: 1,
      max_tokens: 4096,
    });
    const { content: text, tool_calls } = choices[0].message;
    if (!tool_calls?.length || round >= MAX_ROUNDS)
      return text?.split("</think>").pop().trim().slice(0, 300);

    messages.push({ role: "assistant", content: text, tool_calls });
    // One at a time: a save_memory must not overwrite a parallel one.
    for (const call of tool_calls)
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: await runTool(call),
      });
  }
}

// shortcut: third-party archives, Reddit closed its keyless feeds. PullPush stops in
// September 2025, so sample its newest 100. Drop it once Arctic Shift is back up.
const POST_SOURCES = [
  "https://arctic-shift.photon-reddit.com/api/posts/search?subreddit=playboycarti&limit=3&sort=desc",
  "https://api.pullpush.io/reddit/search/submission/?subreddit=playboycarti&size=100&sort=desc&sort_type=created_utc",
];

export async function getCasualInfo() {
  for (const source of POST_SOURCES) {
    try {
      const { data } = await (await fetchOk(source)).json();
      const posts = data.sort(() => Math.random() - 0.5).slice(0, 3);

      return {
        nsfw: posts.some((post) => post.over_18),
        text: posts
          .map((post) =>
            `${post.title}\n${(post.selftext ?? "").slice(0, 500)}`.trim(),
          )
          .join("\n----------------\n"),
        images: posts
          .flatMap((post) =>
            post.gallery_data
              ? post.gallery_data.items.map(
                  (item) => post.media_metadata?.[item.media_id]?.p?.at(-1)?.u,
                )
              : [post.preview?.images?.[0]?.resolutions.at(-1)?.url],
          )
          .filter(Boolean)
          // The archives may keep Reddit's HTML escaping, which breaks signed URLs.
          .map((url) => url.replaceAll("&amp;", "&"))
          .slice(0, MAX_IMAGES),
      };
    } catch (e) {
      console.error("Casual info source failed:", e.message);
    }
  }
  return { text: "", images: [] };
}

export async function downloadImage(url: string) {
  const res = await fetchOk(url);
  const data = Buffer.from(await res.arrayBuffer()).toString("base64");
  return {
    type: "image_url",
    image_url: { url: `data:${res.headers.get("content-type")};base64,${data}` },
  };
}

export async function askAI(data: string) {
  const casual = await getCasualInfo();
  const buildPrompt = () =>
    "Current date: " +
    new Date().toLocaleDateString() +
    "\n Replies: " +
    data +
    "\n----------------\n Your memories (opinions you hold): " +
    (getMemories().join("\n") || "none yet") +
    (casual.text && "\n----------------\n Casual info: " + casual.text);

  if (process.env.hackclub_api_key) {
    try {
      // The moderation API only takes text, so rely on Reddit's NSFW mark for images.
      if (casual.nsfw) throw new Error("Harmful content: NSFW post");
      // Checked separately so long harmless text can't hide a harmful part.
      await Promise.all(
        [data, casual.text, getMemories().join("\n")]
          .filter(Boolean)
          .map(assertNotHarmful),
      );
      const images = (
        await Promise.allSettled(casual.images.map(downloadImage))
      ).flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
      const answer = await chat(
        (body) =>
          hackclub("/chat/completions", { ...body, reasoning: { effort: "low" } }),
        "x-ai/grok-4.20",
        [...baseTools, searchTool],
        [{ type: "text", text: buildPrompt() }, ...images],
      );
      if (answer) return answer;
      console.error("Hack Club AI gave an empty answer, using Groq");
    } catch (e) {
      console.error("Hack Club AI failed, using Groq:", e);
    }
  }

  return (
    (await chat(
      (body) =>
        groq.chat.completions.create({ ...body, reasoning_effort: "low" }),
      "openai/gpt-oss-120b",
      baseTools,
      buildPrompt(),
    )) ||
    "I have nothing to say, maybe no one commented or I just dont want to talk about it."
  );
}

async function createPost(data: string) {
  const rt = new RichText({
    text: data,
  });

  await rt.detectFacets(agent);

  return await agent.post({
    text: rt.text,
    facets: rt.facets,
    createdAt: new Date().toISOString(),
  });
}

async function getData(
  uri = "at://did:plc:jxln4plqdfg7j3zgr6mgrk6t/app.bsky.feed.post/3lbopwtwyps2l",
) {
  let post = await agent.getPostThread({ uri });

  let replies = post.data.thread.replies
    .map(
      (reply) =>
        "From: " +
        reply.post.author.displayName +
        " (@" +
        reply.post.author.handle +
        ")" +
        "\nReply content: " +
        reply.post.record.text +
        "\nLikes: " +
        reply.post.likeCount,
    )
    .join("\n----------------\n");

  replies +=
    "\n----------------\n Last post: " + post.data.thread.post.record.text;

  return replies;
}

async function saveLastPost(
  uri = "at://did:plc:jxln4plqdfg7j3zgr6mgrk6t/app.bsky.feed.post/3lbopwtwyps2l",
) {
  await fs.writeFileSync("lastpost", uri);
}

async function getLastPost() {
  return await fs.readFileSync("lastpost", "utf8");
}

async function newPostJob() {
  let replies = await getData(await getLastPost());
  let AIResponse = await askAI(replies);
  let post = await createPost(AIResponse);
  await saveLastPost(post.uri);
  console.log("Posted: " + post.uri);
}

async function main() {
  console.log("Logging in...");
  await agent.login({
    identifier: process.env.BLUESKY_USERNAME!,
    password: process.env.BLUESKY_PASSWORD!,
  });
  console.log("Online");

  let job = new CronJob(
    "0 */30 * * * *",
    () => newPostJob().catch(console.error),
    null,
    true,
    "America/Los_Angeles",
  );
  job.start();
}

if (import.meta.main) main();
