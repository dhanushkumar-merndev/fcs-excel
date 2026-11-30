/**
 * Headless Frame Renderer using Playwright & FFmpeg.
 * Renders deterministic 30fps frames from template.html and encodes final MP4.
 */
import { chromium } from "@playwright/test";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, rmSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const CHROME_PATH =
  process.env.CHROME_BIN ||
  "/home/dhanushkr/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome";

export async function renderVideo({
  data,
  audioFile,
  outFile,
  fps = 30,
  workDir = "/tmp/leaderboard_render_frames",
}) {
  const duration = data.duration || 10;
  const totalFrames = Math.ceil(duration * fps);
  console.log(`[RENDER] Rendering ${totalFrames} frames at ${fps} fps (~${duration}s)...`);

  // Clean / recreate temp frames folder
  if (existsSync(workDir)) {
    rmSync(workDir, { recursive: true, force: true });
  }
  mkdirSync(workDir, { recursive: true });

  const browser = await chromium.launch({
    executablePath: CHROME_PATH,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--force-color-profile=srgb"],
  });

  const page = await browser.newPage({
    viewport: { width: 1080, height: 1920 },
    deviceScaleFactor: 1,
  });

  const templatePath = path.join(__dirname, "template.html");
  const encoded = encodeURIComponent(JSON.stringify(data));
  await page.goto(`file://${templatePath}?data=${encoded}`);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(400);

  const startMs = Date.now();
  for (let i = 0; i < totalFrames; i++) {
    const t = i / fps;
    await page.evaluate((currT) => window.seek(currT), t);
    const frameFile = path.join(workDir, `f_${String(i).padStart(5, "0")}.jpg`);
    await page.screenshot({ path: frameFile, type: "jpeg", quality: 90 });

    if ((i + 1) % 60 === 0 || i === totalFrames - 1) {
      const pct = Math.round(((i + 1) / totalFrames) * 100);
      const elapsed = ((Date.now() - startMs) / 1000).toFixed(1);
      process.stdout.write(`\r[RENDER] Progress: ${pct}% (${i + 1}/${totalFrames}) - ${elapsed}s`);
    }
  }
  console.log("");
  await browser.close();

  // Assemble with FFmpeg
  console.log("[RENDER] Assembling video with FFmpeg...", outFile);
  const ffmpegArgs = [
    "-y",
    "-framerate", String(fps),
    "-i", path.join(workDir, "f_%05d.jpg"),
    "-i", audioFile,
    "-c:v", "libx264",
    "-pix_fmt", "yuv420p",
    "-crf", "18",
    "-preset", "fast",
    "-c:a", "aac",
    "-b:a", "192k",
    "-shortest",
    outFile,
  ];

  execFileSync("ffmpeg", ffmpegArgs, { stdio: "inherit" });
  console.log(`[RENDER] Finished successfully -> ${outFile}`);

  // Cleanup frames
  rmSync(workDir, { recursive: true, force: true });
  return outFile;
}

// CLI usage if run directly: node render.mjs <data.json> <audioFile> <outFile>
if (process.argv[1] && process.argv[1].endsWith("render.mjs")) {
  const [dataJsonFile, audioFile, outFile] = process.argv.slice(2);
  if (dataJsonFile && audioFile && outFile) {
    const { readFileSync } = await import("node:fs");
    const data = JSON.parse(readFileSync(dataJsonFile, "utf8"));
    await renderVideo({ data, audioFile, outFile });
  }
}

