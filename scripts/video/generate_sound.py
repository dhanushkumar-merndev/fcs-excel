"""Synthesize energetic background music & celebratory sound effects for the Leaderboard Video.

Pure Python + NumPy + SciPy audio synthesis (zero external audio asset dependencies).
Ducks the music during voiceover and places SFX at key narrative moments.
"""
import argparse
import json
import os
import numpy as np
import soundfile as sf
from scipy.signal import butter, sosfilt

SR = 44100


def filt(x, kind, f, order=2):
    return sosfilt(butter(order, f, kind, fs=SR, output="sos"), x)


def tt(d):
    return np.arange(int(d * SR)) / SR


def add(buf, t_sec, x, gain=1.0):
    i = int(t_sec * SR)
    if i >= len(buf):
        return
    x_part = x[: len(buf) - i]
    buf[i : i + len(x_part)] += gain * x_part


def mtof(m):
    return 440.0 * 2.0 ** ((m - 69) / 12.0)


# ---------------- SFX Generators ----------------
def whoosh(d=0.6):
    t = tt(d)
    noise = np.random.normal(0, 1, len(t))
    env = np.sin(np.pi * (t / d)) ** 2
    f_center = 200 + 3000 * np.sin(np.pi * (t / d))
    y = np.zeros_like(noise)
    for i, fc in enumerate(f_center):
        y[i] = noise[i]
    y = filt(y * env, "bandpass", [250, 4500])
    return y * 0.7


def pop(f=750, d=0.15):
    t = tt(d)
    fr = f * (1.0 + 0.8 * np.exp(-t / 0.02))
    phase = 2 * np.pi * np.cumsum(fr) / SR
    return np.sin(phase) * np.exp(-t / 0.035) * (1.0 - np.exp(-t / 0.002))


def chime(notes=[72, 76, 79, 84], d=1.8):
    # Upbeat major arpeggio / success chime
    t = tt(d)
    out = np.zeros(len(t))
    for idx, n in enumerate(notes):
        delay = idx * 0.08
        freq = mtof(n)
        t_sub = t[int(delay * SR) :]
        decay = np.exp(-t_sub / 0.4)
        harm = np.sin(2 * np.pi * freq * t_sub) + 0.3 * np.sin(4 * np.pi * freq * t_sub)
        add(out, delay, harm * decay, 0.3)
    return out


def digital_tick(count=6, interval=0.06):
    d = count * interval + 0.1
    out = np.zeros(int(d * SR))
    for k in range(count):
        t_sub = tt(0.02)
        tick = np.sin(2 * np.pi * (2200 + k * 120) * t_sub) * np.exp(-t_sub / 0.003)
        add(out, k * interval, tick, 0.25)
    return out


# ---------------- Upbeat Background Synth Music ----------------
def generate_synth_music(total_duration):
    t_all = np.arange(int(total_duration * SR)) / SR
    music = np.zeros(len(t_all))

    # 124 BPM electronic pop groove: 1 beat = 60/124 ~ 0.484s
    beat = 60.0 / 124.0
    bar = beat * 4.0

    # Chords (Am - F - C - G)
    chords = [
        [57, 60, 64],  # Am
        [53, 57, 60],  # F
        [48, 52, 55],  # C
        [55, 59, 62],  # G
    ]

    num_bars = int(np.ceil(total_duration / bar)) + 1
    for b in range(num_bars):
        c = chords[b % len(chords)]
        bar_start = b * bar

        # Bass pulse on 1st and 3rd beats
        root_freq = mtof(c[0] - 12)
        for pulse in [0, 1.5, 2.0, 3.0]:
            t_b = tt(0.35)
            bass = np.sin(2 * np.pi * root_freq * t_b) + 0.3 * np.sin(4 * np.pi * root_freq * t_b)
            bass *= np.exp(-t_b / 0.2)
            add(music, bar_start + pulse * beat, bass, 0.25)

        # 16th note arp synth
        for step in range(16):
            t_step = bar_start + step * (beat / 4.0)
            note = c[step % len(c)] + (12 if step % 2 == 1 else 0)
            freq = mtof(note)
            t_a = tt(0.12)
            arp = np.sin(2 * np.pi * freq * t_a) * np.exp(-t_a / 0.05)
            add(music, t_step, arp, 0.12)

        # Kick drum on beats 0, 1, 2, 3
        for beat_idx in range(4):
            t_k = tt(0.2)
            k_freq = 120.0 * np.exp(-t_k / 0.03) + 45.0
            kick = np.sin(2 * np.pi * np.cumsum(k_freq) / SR) * np.exp(-t_k / 0.07)
            add(music, bar_start + beat_idx * beat, kick, 0.22)

    music = filt(music, "highpass", 40)
    music = filt(music, "lowpass", 9500)
    return music


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--vo", required=True, help="Path to voiceover WAV")
    parser.add_argument("--timing", required=True, help="Path to timing.json")
    parser.add_argument("--out", required=True, help="Path to mixed audio output WAV")
    args = parser.parse_args()

    vo, vo_sr = sf.read(args.vo)
    if vo.ndim > 1:
        vo = vo.mean(axis=1)
    if vo_sr != SR:
        # Resample if needed
        import torchaudio
        t_vo = torch.from_numpy(vo).unsqueeze(0).float()
        t_vo = torchaudio.functional.resample(t_vo, vo_sr, SR)
        vo = t_vo.squeeze(0).numpy()

    with open(args.timing, "r", encoding="utf-8") as f:
        timing = json.load(f)

    # Pad 0.8s at end for smooth fadeout
    total_dur = timing["duration"] + 0.8
    total_len = int(total_dur * SR)

    # Align VO
    vo_buf = np.zeros(total_len)
    vo_len = min(len(vo), total_len)
    vo_buf[:vo_len] = vo[:vo_len]

    # Generate music bed
    music = generate_synth_music(total_dur)
    music = music[:total_len]

    # Calculate voice envelope for sidechain ducking
    env_window = int(0.1 * SR)
    vo_abs = np.abs(vo_buf)
    vo_env = np.convolve(vo_abs, np.ones(env_window) / env_window, mode="same")
    vo_env = vo_env / (np.max(vo_env) + 1e-6)

    # Duck music by -12dB when voice is active
    ducking_factor = 1.0 - 0.72 * np.clip(vo_env * 3.5, 0.0, 1.0)
    ducked_music = music * ducking_factor * 0.45

    # Master SFX buffer
    sfx = np.zeros(total_len)
    # Intro whoosh
    add(sfx, 0.1, whoosh(0.5), 0.5)
    # Ticker tick early
    add(sfx, 1.2, digital_tick(count=5), 0.4)
    # Success fanfare / chime around rank reveal (~2.8s)
    add(sfx, 2.7, chime(), 0.6)
    # Secondary pop
    add(sfx, 4.2, pop(680), 0.4)

    # Fade out music smoothly at end
    fade_len = int(0.8 * SR)
    fade_curve = np.linspace(1.0, 0.0, fade_len)
    ducked_music[-fade_len:] *= fade_curve
    sfx[-fade_len:] *= fade_curve

    # Mix down to stereo
    left = vo_buf * 0.95 + ducked_music * 0.85 + sfx * 0.8
    right = vo_buf * 0.95 + ducked_music * 0.85 + sfx * 0.8

    # Stereo width enhancement for music
    diff = ducked_music * 0.15
    left += diff
    right -= diff

    mix = np.column_stack((left, right))
    # Soft limiter / normalization to -1.0 dB peak
    peak = np.max(np.abs(mix))
    if peak > 0:
        mix = mix / peak * 0.92

    sf.write(args.out, mix, SR)
    print(f"[SOUND] Mixed audio saved to {args.out} ({total_dur:.2f}s)", flush=True)


if __name__ == "__main__":
    main()

