"""In-process Qwen3-TTS generation for the lab experiments (same call as server.py: streamed ICL clone)."""
import os
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"
import resource
import subprocess
import time

import numpy as np

from common import MODEL, REF_AUDIO, REF_TEXT, SR


def rss_mb():
    return int(subprocess.check_output(["ps", "-o", "rss=", "-p", str(os.getpid())]).strip()) / 1024


class Gen:
    def __init__(self):
        from mlx_audio.tts.utils import load
        from mlx_audio.utils import load_audio
        import mlx.core as mx
        self.mx = mx
        self.model = load(MODEL)
        mx.eval(self.model.parameters())
        self.ref_audio = load_audio(REF_AUDIO, sample_rate=SR)
        mx.eval(self.ref_audio)
        self.ref_text = open(REF_TEXT, encoding="utf-8").read().strip()
        self.gen("Okay, let me take a look at that for you.", 1.0)  # warm

    def gen(self, text, interval=1.0, seed=None, temperature=None, top_p=None, top_k=None, rep=None):
        """-> dict(audio, ttfa_ms, gen_ms, audio_ms, rtf, pieces[(t_ms, samples)]). interval None/0 = non-streaming."""
        mx = self.mx
        if seed is not None:
            mx.random.seed(seed)
        kw = {}
        if temperature is not None:
            kw["temperature"] = temperature
        if top_p is not None:
            kw["top_p"] = top_p
        if top_k is not None:
            kw["top_k"] = top_k
        if rep is not None:
            kw["repetition_penalty"] = rep
        stream = bool(interval)
        t0 = time.monotonic()
        pieces, chunks, ttfa = [], [], None
        g = self.model.generate(text, ref_audio=self.ref_audio, ref_text=self.ref_text, stream=stream,
                                streaming_interval=interval or 2.0, **kw)
        for r in g:
            a = np.array(r.audio, dtype=np.float32).reshape(-1)
            if a.size == 0:
                continue
            t = (time.monotonic() - t0) * 1000
            if ttfa is None:
                ttfa = t
            pieces.append((round(t, 1), int(a.size)))
            chunks.append(a)
        gen_ms = (time.monotonic() - t0) * 1000
        audio = np.concatenate(chunks) if chunks else np.zeros(0, np.float32)
        am = audio.size / SR * 1000
        return {"audio": audio, "ttfa_ms": ttfa, "gen_ms": gen_ms, "audio_ms": am, "rtf": gen_ms / am if am else None, "pieces": pieces}

    def peak_mb(self, reset=False):
        mx = self.mx
        try:
            p = mx.get_peak_memory() / 1e6
            if reset:
                mx.reset_peak_memory()
            return p
        except Exception:
            return None
