import json
import os
from pathlib import Path
import sys
import wave

from faster_whisper import WhisperModel
import av
import numpy as np


def bounded_audio(path, seconds):
    samples_left = int(seconds * 16000)
    chunks = []
    resampler = av.AudioResampler(format="s16", layout="mono", rate=16000)
    with av.open(path, metadata_errors="ignore") as media:
        for frame in media.decode(audio=0):
            for converted in resampler.resample(frame):
                samples = converted.to_ndarray().ravel()[:samples_left].copy()
                chunks.append(samples)
                samples_left -= len(samples)
                if samples_left == 0:
                    break
            if samples_left == 0:
                break
        else:
            for converted in resampler.resample(None):
                chunks.append(converted.to_ndarray().ravel()[:samples_left].copy())
    if not chunks:
        return np.array([], dtype=np.float32)
    return np.concatenate(chunks).astype(np.float32) / 32768


def main():
    model_path = Path(sys.argv[1])
    wav_path = sys.argv[2]
    duration_limit = float(sys.argv[3]) if len(sys.argv) > 3 else 20
    if not (model_path / "model.bin").is_file():
        raise ValueError("An existing local Whisper model is required")
    device = "cpu" if os.environ.get("VIDEO_SCOUT_CPU_ASR") == "1" else "cuda"
    audio_input = wav_path
    if device == "cpu":
        audio_input = bounded_audio(wav_path, duration_limit)
        duration = len(audio_input) / 16000
    else:
        with wave.open(wav_path, "rb") as audio:
            duration = audio.getnframes() / audio.getframerate()
    if not 0 < duration <= duration_limit <= 1802:
        raise ValueError("Unexpected audio duration")
    precision = "int8" if device == "cpu" else "float16"
    model = WhisperModel(str(model_path), device=device, compute_type=precision, local_files_only=True)
    segments, info = model.transcribe(audio_input, beam_size=3, vad_filter=True)
    result = {
        "device": device,
        "duration": duration,
        "language": info.language,
        "segments": [
            {"start": item.start, "end": item.end, "text": item.text.strip()}
            for item in segments
        ],
    }
    if not result["segments"] and sys.argv[4:5] == ["probe-empty"]:
        # Keep speculative text out of the evidence cache and reports.
        probe, _ = model.transcribe(audio_input, beam_size=3, vad_filter=False,
                                    condition_on_previous_text=False)
        cue_count = 0
        speech_candidates = 0
        for item in probe:
            if item.text.strip():
                cue_count += 1
                if item.no_speech_prob < 0.3 and item.avg_logprob >= -0.8:
                    speech_candidates += 1
        result["no_vad"] = {"cue_count": cue_count, "speech_candidates": speech_candidates,
                            "vad_retained_seconds": getattr(info, "duration_after_vad", None)}
    print(json.dumps(result, ensure_ascii=True))


if __name__ == "__main__":
    main()
