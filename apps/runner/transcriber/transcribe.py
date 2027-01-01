"""The Vault's transcriber (.specs/runner-vault.md "Speech"): one video or
audio file heard on this machine with a local whisper model, for free.

  python transcribe.py load <model dir>             fetch the model, print `loaded`
  python transcribe.py hear <model dir> <file> <max seconds>

`hear` prints one JSON object a line: `{"text", "start", "end"}` per piece
heard (seconds into the file: the chunk's place plus the piece's own), then
`{"done", "duration", "language", "partial"}`. A file whose sound cannot be
read ends with `{"unreadable": why}` and exit 2; anything else is the
transcriber's own failure.

The file is decoded and heard five minutes at a time, so an hours-long take
is never whole in memory. No network in `hear`: the model is read from disk.
"""

import json
import sys

import av
import numpy as np
from faster_whisper import WhisperModel

MODEL = "base"
RATE = 16000
CHUNK_SECONDS = 300


def model(root, offline):
    return WhisperModel(
        MODEL, device="cpu", compute_type="int8", download_root=root, local_files_only=offline
    )


def chunks(path):
    """The file's sound, mono at 16 kHz, CHUNK_SECONDS at a time."""
    with av.open(path) as container:
        stream = next((s for s in container.streams if s.type == "audio"), None)
        if stream is None:
            return
        resampler = av.AudioResampler(format="s16", layout="mono", rate=RATE)
        held, count = [], 0

        def take(frames):
            nonlocal count
            for frame in frames:
                samples = frame.to_ndarray().reshape(-1)
                held.append(samples)
                count += samples.shape[0]

        for frame in container.decode(stream):
            take(resampler.resample(frame))
            if count >= CHUNK_SECONDS * RATE:
                yield np.concatenate(held).astype(np.float32) / 32768.0
                held, count = [], 0
        take(resampler.resample(None))
        if count:
            yield np.concatenate(held).astype(np.float32) / 32768.0


def say(line):
    print(json.dumps(line), flush=True)


def hear(root, path, max_seconds):
    whisper = model(root, True)
    offset, language, partial = 0.0, None, False
    try:
        for audio in chunks(path):
            if offset >= max_seconds:
                partial = True
                break
            # The language is found on the first chunk and kept for the rest.
            # Greedy (beam 1): the words are for search, and it hears faster.
            segments, info = whisper.transcribe(
                audio, language=language, vad_filter=True, beam_size=1
            )
            language = language or info.language
            for segment in segments:
                say(
                    {
                        "text": segment.text.strip(),
                        "start": offset + segment.start,
                        "end": offset + segment.end,
                    }
                )
            offset += audio.shape[0] / RATE
    except (av.FFmpegError, ValueError) as err:
        say({"unreadable": str(err)[:200]})
        sys.exit(2)
    say({"done": True, "duration": offset, "language": language, "partial": partial})


if __name__ == "__main__":
    if sys.argv[1] == "load":
        model(sys.argv[2], False)
        print("loaded", flush=True)
    else:
        hear(sys.argv[2], sys.argv[3], float(sys.argv[4]))
