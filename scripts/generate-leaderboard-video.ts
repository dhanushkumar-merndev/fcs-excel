/**
 * Leaderboard Video Generator.
 *
 * Generates a broadcast-quality personalized leaderboard celebration video for a user,
 * using local VoiceStudio OmniVoice (Indian girl accent or Agastya voice clone).
 *
 * Usage:
 *   pnpm video:leaderboard --name "Dhanush" --rank 1 --desk "BDE 1" --points 145 --calls 28 --bookings 2 --voice girl
 *   pnpm video:leaderboard --voice agastya
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { renderVideo } from "./video/render.mjs";

const PYTHON_VENV =
  process.env.VOICESTUDIO_PYTHON ||
  path.join(os.homedir(), ".config/VoiceStudio/runtime/project/.venv/bin/python");

const HERE = path.dirname(new URL(import.meta.url).pathname);
const WORK_DIR = "/tmp/leaderboard_video_pipeline";

function parseArgs() {
  const args = process.argv.slice(2);
  const get = (key: string, def = "") => {
    const idx = args.indexOf(`--${key}`);
    if (idx !== -1 && idx + 1 < args.length) return args[idx + 1];
    const prefix = `--${key}=`;
    const found = args.find((a) => a.startsWith(prefix));
    return found ? found.slice(prefix.length) : def;
  };

  return {
    name: get("name", "Dhanush"),
    rank: Number(get("rank", "1")),
    desk: get("desk", "BDE 1 · Lead Generation"),
    points: Number(get("points", "145")),
    calls: Number(get("calls", "28")),
    connected: Number(get("connected", "16")),
    quotes: Number(get("quotes", "4")),
    bookings: Number(get("bookings", "2")),
    voice: (get("voice", "girl").toLowerCase() === "agastya" ? "agastya" : "girl") as "girl" | "agastya",
    out: get("out", ""),
    text: get("text", ""),
  };
}

function buildNarrationText(opts: ReturnType<typeof parseArgs>) {
  if (opts.text) return opts.text;

  const parts: string[] = [];
  parts.push("Here is your daily sales leaderboard update!");
  parts.push(`Huge shoutout to ${opts.name} on ${opts.desk} for an incredible performance.`);

  if (opts.rank === 1) {
    parts.push(`Taking the number one spot on the leaderboard with ${opts.points} points!`);
  } else {
    parts.push(`Securing Rank ${opts.rank} with a solid ${opts.points} points.`);
  }

  const activities: string[] = [];
  if (opts.calls > 0) activities.push(`${opts.calls} calls logged`);
  if (opts.connected > 0) activities.push(`${opts.connected} connected`);
  if (opts.quotes > 0) activities.push(`${opts.quotes} quotations sent`);
  if (activities.length > 0) {
    parts.push(`Delivering high impact with ${activities.join(", ")}.`);
  }

  if (opts.bookings > 0) {
    parts.push(
      `And locking in ${opts.bookings} confirmed ${opts.bookings === 1 ? "booking" : "bookings"}! Outstanding work, keep crushing those targets!`
    );
  } else {
    parts.push("Fantastic momentum today! Let's keep pushing for the top tomorrow.");
  }

  return parts.join(" ");
}

async function main() {
  const opts = parseArgs();
  console.log("=================================================");
  console.log("    FCS SALES LEADERBOARD VIDEO GENERATOR        ");
  console.log("=================================================");
  console.log(`Performer: ${opts.name} (Rank #${opts.rank}, ${opts.desk})`);
  console.log(`Stats:     ${opts.points} pts | ${opts.calls} calls | ${opts.bookings} bookings`);
  console.log(`Voice:     ${opts.voice === "girl" ? "Indian Girl Accent (OmniVoice)" : "Agastya (OmniVoice Clone)"}`);

  if (!existsSync(PYTHON_VENV)) {
    throw new Error(`VoiceStudio Python venv not found at ${PYTHON_VENV}`);
  }

  mkdirSync(WORK_DIR, { recursive: true });
  const voAudio = path.join(WORK_DIR, "voiceover.wav");
  const timingJson = path.join(WORK_DIR, "timing.json");
  const mixedAudio = path.join(WORK_DIR, "audio_mix.wav");

  const todayStr = new Intl.DateTimeFormat("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(new Date());

  const narration = buildNarrationText(opts);
  console.log("\n[SCRIPT NARRATION]:");
  console.log(`"${narration}"\n`);

  // Step 1: Voice Generation via local OmniVoice
  console.log("--- STEP 1: GENERATING VOICEOVER VIA LOCAL OMNIVOICE ---");
  const genVoScript = path.join(HERE, "video", "generate_vo.py");
  execFileSync(
    PYTHON_VENV,
    [
      genVoScript,
      "--text", narration,
      "--voice", opts.voice,
      "--out", voAudio,
      "--timing", timingJson,
      "--work-dir", path.join(WORK_DIR, "takes"),
    ],
    {
      env: {
        ...process.env,
        HF_HUB_OFFLINE: "1",
        PYTORCH_CUDA_ALLOC_CONF: "expandable_segments:True",
      },
      stdio: "inherit",
    }
  );

  // Step 2: Audio Synthesis & Mixing (Background Music + Sound Effects)
  console.log("\n--- STEP 2: SYNTHESIZING MUSIC & SFX MIX ---");
  const genSoundScript = path.join(HERE, "video", "generate_sound.py");
  execFileSync(
    PYTHON_VENV,
    [
      genSoundScript,
      "--vo", voAudio,
      "--timing", timingJson,
      "--out", mixedAudio,
    ],
    { stdio: "inherit" }
  );

  // Step 3: Motion Graphics Rendering
  console.log("\n--- STEP 3: RENDERING 1080x1920 VIDEO FRAMES ---");
  const timingData = JSON.parse(readFileSync(timingJson, "utf8"));
  const cleanName = opts.name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const defaultOutName = `leaderboard-${cleanName}-rank${opts.rank}.mp4`;
  const finalOut = opts.out
    ? path.resolve(opts.out)
    : path.join(os.homedir(), "Videos", defaultOutName);

  const videoData = {
    name: opts.name,
    rank: opts.rank,
    desk: opts.desk,
    points: opts.points,
    calls: opts.calls,
    connected: opts.connected,
    quotes: opts.quotes,
    bookings: opts.bookings,
    date: `Today · ${todayStr}`,
    duration: timingData.duration + 0.8,
    words: timingData.words,
  };

  await renderVideo({
    data: videoData,
    audioFile: mixedAudio,
    outFile: finalOut,
    fps: 30,
  });

  console.log("\n=================================================");
  console.log("             VIDEO GENERATION COMPLETE!          ");
  console.log("=================================================");
  console.log(`Video File: ${finalOut}`);
  console.log(`Duration:   ~${(timingData.duration + 0.8).toFixed(1)}s`);
  console.log(`Voice:      ${opts.voice}`);
  console.log("=================================================\n");
}

main().catch((err) => {
  console.error("\n[ERROR]", err);
  process.exit(1);
});

