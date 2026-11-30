"""Generate Voiceover for Leaderboard Video using local VoiceStudio OmniVoice.

Supports:
1. "girl" - Indian girl accent (OmniVoice voice design: female, young adult, indian accent)
2. "agastya" - Cloned voice of Agastya (Star Growth Hub) using reference audio

Outputs:
- Polished audio file (.wav)
- Word-level timestamps JSON (timing.json) for video subtitle sync and animation triggers
"""
import argparse
import difflib
import json
import os
import re
import subprocess
import sys
import torch
import torchaudio

HERE = os.path.dirname(os.path.abspath(__file__))
AGASTYA_REF = os.path.expanduser("~/.agents/skills/agastya-voice/assets/agastya-ref.wav")
if not os.path.exists(AGASTYA_REF):
    AGASTYA_REF = os.path.expanduser("~/.claude/skills/agastya-voice/assets/agastya-ref.wav")

AGASTYA_REF_TEXT = (
    "Hey, I'm from Star Growth Hub in Banashankari, Bengaluru. We help salons, clinics and local shops "
    "get found on Google. When someone searches hair salon near me, the top three places in the map pack "
    "get almost all the calls."
)

EQ_FILTERS = {
    "girl": (
        "highpass=f=85,equalizer=f=250:t=q:w=1.0:g=1.5,equalizer=f=900:t=q:w=1.2:g=-1.5,"
        "equalizer=f=5000:t=q:w=1.2:g=2,highshelf=f=9000:g=2,deesser=i=0.3,"
        "acompressor=threshold=-20dB:ratio=2.2:attack=10:release=150:makeup=2,"
        "adelay=250:all=1,apad=pad_dur=0.5,loudnorm=I=-15:TP=-1.5:LRA=9"
    ),
    "agastya": (
        "pan=mono|c0=0.5*c0+0.5*c1,adelay=300:all=1,apad=pad_dur=0.5,highpass=f=65,"
        "equalizer=f=160:t=q:w=1.0:g=3,equalizer=f=700:t=q:w=1.2:g=-3,equalizer=f=4200:t=q:w=1.2:g=2,"
        "highshelf=f=9000:g=3,deesser=i=0.3,acompressor=threshold=-20dB:ratio=2.2:attack=10:release=150:makeup=2,"
        "loudnorm=I=-15:TP=-1.5:LRA=9"
    )
}

norm = lambda s: re.sub(r"[^a-z0-9 ]", " ", re.sub(r"\[[a-z-]+\]", " ", s.lower()).replace("'", "")).split()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--text", required=True, help="Narration text")
    parser.add_argument("--voice", default="girl", choices=["girl", "agastya"], help="Voice profile")
    parser.add_argument("--speed", type=float, default=1.0, help="Speech speed multiplier")
    parser.add_argument("--takes", type=int, default=2, help="Number of takes")
    parser.add_argument("--out", required=True, help="Path for output audio file")
    parser.add_argument("--timing", required=True, help="Path for output word timings JSON")
    parser.add_argument("--work-dir", default="/tmp/leaderboard_video_work", help="Working dir for takes")
    args = parser.parse_args()

    os.makedirs(args.work_dir, exist_ok=True)
    out_audio = os.path.abspath(os.path.expanduser(args.out))
    out_timing = os.path.abspath(os.path.expanduser(args.timing))
    os.makedirs(os.path.dirname(out_audio), exist_ok=True)
    os.makedirs(os.path.dirname(out_timing), exist_ok=True)

    print(f"[VO] Loading OmniVoice for voice '{args.voice}'...", flush=True)
    from omnivoice.models.omnivoice import OmniVoice, OmniVoiceGenerationConfig
    model = OmniVoice.from_pretrained("k2-fsa/OmniVoice", device_map="cuda", dtype=torch.bfloat16)
    gc = OmniVoiceGenerationConfig(num_step=48, guidance_scale=2.0)

    takes_paths = []
    if args.voice == "girl":
        instruct = "female, young adult, moderate pitch, indian accent"
        for k in range(args.takes):
            torch.manual_seed(7300 + k * 19)
            p = os.path.join(args.work_dir, f"take_girl_{k+1}.wav")
            print(f"[VO] Generating take {k+1}/{args.takes}...", flush=True)
            a = model.generate(text=args.text, language="English", instruct=instruct, speed=args.speed, generation_config=gc)
            torchaudio.save(p, a[0].float().cpu(), model.sampling_rate)
            takes_paths.append(p)
    else:
        # Agastya voice clone
        if not os.path.exists(AGASTYA_REF):
            raise FileNotFoundError(f"Agastya reference audio not found at {AGASTYA_REF}")
        prompt = model.create_voice_clone_prompt(ref_audio=AGASTYA_REF, ref_text=AGASTYA_REF_TEXT)
        for k in range(args.takes):
            torch.manual_seed(5000 + k * 17)
            p = os.path.join(args.work_dir, f"take_agastya_{k+1}.wav")
            print(f"[VO] Generating take {k+1}/{args.takes}...", flush=True)
            a = model.generate(text=args.text, language="English", voice_clone_prompt=prompt, speed=args.speed, generation_config=gc)
            torchaudio.save(p, a[0].float().cpu(), model.sampling_rate)
            takes_paths.append(p)

    del model
    torch.cuda.empty_cache()

    # Step 2: Use faster-whisper on CPU to pick the clearest take and get word timestamps
    print("[VO] Transcribing and evaluating takes with faster-whisper...", flush=True)
    from faster_whisper import WhisperModel
    asr = WhisperModel("small.en", device="cpu", compute_type="int8", cpu_threads=8)

    best_take = None
    best_words = []
    best_score = -1.0

    target_tokens = norm(args.text)

    for p in takes_paths:
        segments, info = asr.transcribe(p, word_timestamps=True)
        words = []
        heard_text = []
        for s in segments:
            for w in s.words:
                words.append({
                    "word": w.word.strip(),
                    "start": round(float(w.start), 2),
                    "end": round(float(w.end), 2)
                })
                heard_text.append(w.word)
        heard_str = " ".join(heard_text).strip()
        score = difflib.SequenceMatcher(None, target_tokens, norm(heard_str)).ratio()
        print(f"[VO] {os.path.basename(p)} score: {score:.2f} | heard: {heard_str[:60]}...", flush=True)
        if score > best_score or best_take is None:
            best_score = score
            best_take = p
            best_words = words

    print(f"[VO] Selected take: {os.path.basename(best_take)} (accuracy: {best_score:.2f})", flush=True)

    # Step 3: Polish with FFmpeg filter chain
    filter_chain = EQ_FILTERS.get(args.voice, EQ_FILTERS["girl"])
    cmd = [
        "ffmpeg", "-v", "error", "-y",
        "-i", best_take,
        "-af", filter_chain,
        "-ac", "1",
        "-ar", "44100",
        "-c:a", "pcm_s16le",
        out_audio
    ]
    subprocess.run(cmd, check=True)

    # Calculate actual duration of final polished audio
    probe_cmd = [
        "ffprobe", "-v", "error", "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1", out_audio
    ]
    final_dur_str = subprocess.check_output(probe_cmd).decode().strip()
    final_dur = round(float(final_dur_str), 2)

    # Save timing json
    timing_data = {
        "text": args.text,
        "voice": args.voice,
        "duration": final_dur,
        "words": best_words
    }
    with open(out_timing, "w", encoding="utf-8") as f:
        json.dump(timing_data, f, indent=2)

    print(f"[VO] Audio saved to {out_audio} (duration: {final_dur}s)", flush=True)
    print(f"[VO] Timings saved to {out_timing}", flush=True)


if __name__ == "__main__":
    main()

