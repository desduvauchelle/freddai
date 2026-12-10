"""Shared pieces for the TTS smoothness bench. Stdlib + numpy (+ scipy for wav-free math). Run with the TTS venv python.

All outputs go to OUT (outside the repo). Nothing here writes into the repo.
"""
import json
import os
import shlex
import re
import subprocess
import sys
import threading
import time
import wave

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
SERVER = os.path.join(os.path.dirname(HERE), "voice-tts", "server.py")
PROTO_SERVER = os.path.join(HERE, "proto_server.py")
TTS_ROOT = "/Users/denisduvauchelle/Library/Application Support/com.freddai.desktop/voice/tts"
VENV_PY = os.path.join(TTS_ROOT, "venv/bin/python")
VOICE_DIR = os.path.join(TTS_ROOT, "voices/irish-dublin-03")
REF_AUDIO = os.path.join(VOICE_DIR, "reference.wav")
REF_TEXT = os.path.join(VOICE_DIR, "reference.txt")
MODEL = "mlx-community/Qwen3-TTS-12Hz-0.6B-Base-8bit"
OUT = "/Users/denisduvauchelle/Documents/voice-library/bench/smooth"
STT_PY = os.path.join(OUT, "stt-venv/bin/python")
SR = 24000

# ------------------------------------------------------------------------------------------------
# Test replies (raw markdown, as an LLM would produce them)
# ------------------------------------------------------------------------------------------------
REPLIES = {
    "SHORT": "Sure, I can do that for you.",
    "MEDIUM": ("I checked your calendar and you have two meetings tomorrow morning. "
               "The first one is at nine with the design team, and the second is at eleven with the finance lead about the budget. "
               "After that your afternoon is completely free, so you could finally get some focused work done."),
    "LONG": ("I looked through the report you sent over last night, and the short version is that the numbers are healthier than you feared. "
             "Revenue grew steadily across every quarter, although most of the growth came from existing customers rather than new ones, "
             "which is worth keeping an eye on. Costs stayed flat, mainly because the hiring plan slipped by a few months.\n\n"
             "There are two things I would raise with the team before the board meeting. First, the churn figure for the smaller accounts "
             "is higher than it looks, because a handful of large renewals are hiding it. Second, the forecast assumes the new pricing "
             "lands in March, and nothing in the plan says what happens if it is delayed. If you like, I can draft a one page summary "
             "that covers both points in plain language."),
    "LIST": ("Here are the five things I would do before the launch next week:\n\n"
             "- Run the full test suite on the release branch and fix anything that fails.\n"
             "- Ask two customers to try the new onboarding flow and watch where they get stuck.\n"
             "- Update the pricing page so it matches the plan names inside the app.\n"
             "- Write a short announcement email and have someone else proofread it.\n"
             "- Book thirty minutes on launch morning to check the dashboards together.\n"),
    "CODE": ("The slow query comes from `loadAccounts()` which runs once per row, so a page with 3.5 GB of cached rows takes a while. "
             "Here is the fix:\n\n```ts\nconst rows = await db.query(\"select * from accounts\");\nreturn rows.map(toAccount);\n```\n\n"
             "I measured it against https://example.com/benchmarks/run/4821 and the request id was 9f3a1c7e5b2d4086a1f0c3d9e7b5a214. "
             "It dropped from $1,200 of compute a month to about $300, e.g. on v2.1.0 of the worker. "
             "Let me know if you want me to roll it out."),
}
REPLY_ORDER = ["SHORT", "MEDIUM", "LONG", "LIST", "CODE"]

# ------------------------------------------------------------------------------------------------
# Python port of the app's clean-up (packages/app/src/conversation/readAloudText.ts + voiceCallMarkup.ts)
# Re-implemented by hand (not run through node): spoken-tag render, fenced code removal, table/rule skip, heading/list items
# as their own blocks, inline markdown/link/URL clean-up, abbreviation-aware sentence split.
# NOT ported: the MIN_SENTENCE (24 chars) fragment merge, MAX_SENTENCE splitLong and HARD_CAP (none triggers on the test replies).
# ------------------------------------------------------------------------------------------------
ABBREVIATIONS = {"mr", "mrs", "ms", "dr", "prof", "sr", "jr", "vs", "st", "approx", "inc", "ltd", "no"}
HAS_WORD = re.compile(r"[^\W_]", re.U)
END_CLOSERS = "[)\"'”’\\]]*"
BOUNDARY_CLOSED = re.compile(r"[.!?…]+" + END_CLOSERS + r"(?=\s|$)")
BOUNDARY_OPEN = re.compile(r"[.!?…]+" + END_CLOSERS + r"(?=\s)")


def render_spoken(t):
    if "spoken>" not in t:
        return t
    t = re.sub(r"<spoken>([\s\S]*?)</spoken>[ \t]*(?:\r?\n)*", lambda m: m.group(1).strip() + "\n\n", t)
    return re.sub(r"</?spoken>", "", t)


def inline(line):
    line = re.sub(r"!\[[^\]]*\]\([^)]*\)", " ", line)
    line = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", line)
    line = re.sub(r"https?://[^\s<>)\]]+", "link", line, flags=re.I)
    line = re.sub(r"</?[a-z][^>]*>", " ", line, flags=re.I)
    line = re.sub(r"`+([^`]*)`+", r"\1", line)
    line = re.sub(r"(\*\*|__)(.+?)\1", r"\2", line)
    line = re.sub(r"\*(\S(?:[^*]*\S)?)\*", r"\1", line)
    line = re.sub(r"(?<![^\W_])_(\S(?:[^_]*\S)?)_(?![^\W_])", r"\1", line)
    line = re.sub(r"~~(.+?)~~", r"\1", line)
    return re.sub(r"\s+", " ", line).strip()


def blocks(raw, done):
    """-> list of (kind 'p'|'item', cleaned_text, closed). The last block is open while the raw text may still grow."""
    text = render_spoken(raw)
    text = re.sub(r"(^|\n)[ \t]*(```|~~~)[\s\S]*?(?:\n[ \t]*\2[^\n]*|$)", lambda m: m.group(1) + "\n", text)
    out, para = [], []

    def flush():
        nonlocal para
        if para:
            out.append(("p", " ".join(para)))
        para = []

    for rawline in re.split(r"\r?\n", text):
        line = rawline.strip()
        if not line:
            flush()
            continue
        if re.match(r"^\|", line) or (re.match(r"^[-:| ]{3,}$", line) and "-" in line and "|" in line) or re.match(r"^([-*_])(\s*\1){2,}$", line):
            flush()
            continue
        m = re.match(r"^#{1,6}\s+(.*)$", line) or re.match(r"^(?:[-*+]|\d+[.)])\s+(.*)$", line)
        if m:
            flush()
            out.append(("item", m.group(1)))
            continue
        para.append(re.sub(r"^>\s?", "", line))
    flush()
    res = []
    ends_nl = raw.endswith("\n")
    for i, (kind, b) in enumerate(out):
        c = inline(b)
        if not HAS_WORD.search(c):
            continue
        last = i == len(out) - 1
        res.append([kind, c, (not last) or done or ends_nl])
    return [tuple(x) for x in res]


def _abbrev(block, last, at):
    m = re.search(r"([A-Za-z][A-Za-z.]*)$", block[last:at])
    tok = m.group(1).lower() if m else None
    return bool(tok and (tok in ABBREVIATIONS or re.match(r"^(?:[a-z]\.)+[a-z]$", tok)))


def find_sentence_end(text, closed):
    """Index just past the first complete sentence in `text` (already lstripped) or None."""
    rx = BOUNDARY_CLOSED if closed else BOUNDARY_OPEN
    for m in rx.finditer(text):
        if m.group(0) == "." and _abbrev(text, 0, m.start()):
            continue
        return m.end()
    return len(text) if closed and text.strip() else None


def speakable_sentences(raw):
    """Whole-message read-aloud: the list of sentences (what `speakableSentences` returns, minus merge/split-long)."""
    out = []
    for kind, c, closed in blocks(raw, True):
        s = c if re.search(r"[.!?…:;][\"')”’\]]*$", c) else c + "."
        while s.strip():
            e = find_sentence_end(s.lstrip(), True)
            t = s.lstrip()
            out.append(t[:e].strip())
            s = t[e:]
    return [x for x in out if HAS_WORD.search(x)]


# ------------------------------------------------------------------------------------------------
# Chunkers
# ------------------------------------------------------------------------------------------------
CONJ = {"and", "but", "so", "because", "which", "while", "although", "then", "or", "though", "since", "when", "if"}


def cut_clause(words_complete, minw, fallback_at, fb_n=None):
    """words_complete: list of whitespace-delimited words that are fully arrived. Returns k (cut after k words) or None.
    Boundary = word ending in , ; : or an em/en dash token, or the next word is a conjunction; needs >= minw words before the cut.
    Falls back to a plain cut after `minw` words once `fallback_at` words are available (flag returned)."""
    n = len(words_complete)
    for k in range(minw, n):
        w = words_complete[k - 1]
        if re.search(r"[,;:—–]$", w) or w in ("-", "—", "–"):
            return k, "boundary"
        if words_complete[k].lower() in CONJ and k >= minw:
            return k, "boundary"
    if n >= fallback_at:
        return (fb_n or minw), "fallback"
    return None, None


class Chunker:
    """Incremental chunker over a growing raw reply. push(raw, done) -> [(text, join_before, kind)].
    first_min: None = whole first sentence; N = first chunk is the first clause with >= N words (see cut_clause).
    later_min/later_over: sentences longer than `later_over` words are split at clauses with >= later_min words (None = never).
    fallback_at: words to wait for a natural boundary before a plain N-word cut."""

    def __init__(self, first_min=None, later_min=None, later_over=None, fallback_at=12, fb_n=None):
        self.fb_n = fb_n
        self.first_min, self.later_min, self.later_over, self.fallback_at = first_min, later_min, later_over, fallback_at
        self.bi = 0           # current block index
        self.off = 0          # chars of cleaned block already consumed
        self.n_out = 0
        self.prev_kind = None
        self.cont = False     # next chunk continues the same sentence (clause remainder)
        self.fallback_cuts = 0

    def _join(self, block_kind, new_block):
        if self.n_out == 0:
            return None
        if self.cont:
            return "clause"
        if new_block:
            return "item" if (block_kind == "item" or self.prev_kind == "item") else "paragraph"
        return "sentence"

    def push(self, raw, done):
        out = []
        bl = blocks(raw, done)
        while self.bi < len(bl):
            kind, c, closed = bl[self.bi]
            if not closed:  # drop a trailing partly-arrived token that may still change under markdown clean-up
                m = re.search(r"\S+$", c)
                if m and re.search(r"[*_\[\(<`~]", m.group(0)):
                    c = c[: m.start()]
            new_block = self.off == 0
            text = c[self.off:]
            lead = len(text) - len(text.lstrip())
            body = text.lstrip()
            if not body:
                if closed:
                    self.bi += 1
                    self.off = 0
                    self.cont = False
                    continue
                break
            end = find_sentence_end(body, closed)
            cutinfo = None
            sent = body[:end] if end is not None else body
            words_all = sent.split()
            early = self.first_min if self.n_out == 0 else (self.later_min if (self.later_over and len(words_all) > self.later_over) else None)
            if early:
                complete = body.split() if (body.endswith((" ", "\n")) or end is not None) else body.split()[:-1]
                # for a known-complete sentence use all its words
                if end is not None:
                    complete = words_all
                k, how = cut_clause(complete, early, self.fallback_at if end is None else min(self.fallback_at, len(complete) + 1), self.fb_n)
                if k is not None and (end is None or k < len(words_all)):
                    # cut after k words
                    pos = 0
                    for _ in range(k):
                        mm = re.compile(r"\S+\s*").match(body, pos)
                        pos = mm.end()
                    chunk = body[:pos].strip()
                    out.append((chunk, self._join(kind, new_block), "clause" if how == "boundary" else "fallback"))
                    if how == "fallback":
                        self.fallback_cuts += 1
                    self.n_out += 1
                    self.prev_kind = kind
                    self.off += lead + pos
                    self.cont = True
                    continue
            if end is None:
                break
            out.append((sent.strip(), self._join(kind, new_block), "sentence"))
            self.n_out += 1
            self.prev_kind = kind
            self.off += lead + end
            self.cont = False
        return out


# ------------------------------------------------------------------------------------------------
# Helper process client
# ------------------------------------------------------------------------------------------------
class Helper:
    def __init__(self, server=SERVER, args=(), tee_dir=None, interval=1.0, env_extra=None, log_path=None):
        cmd = shlex.split(os.environ.get("TTS_CMD_PREFIX", "")) + [VENV_PY, server, "--model", MODEL, "--ref-audio", REF_AUDIO, "--ref-text-file", REF_TEXT,
               "--streaming-interval", str(interval)]
        if tee_dir:
            os.makedirs(tee_dir, exist_ok=True)
            cmd += ["--tee-dir", tee_dir]
        cmd += list(args)
        env = dict(os.environ)
        env.update(env_extra or {})
        self.log_path = log_path
        self.proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
        self.events = []
        self.cv = threading.Condition()
        self.err = []
        self.log_path = log_path
        threading.Thread(target=self._rd, daemon=True).start()
        threading.Thread(target=self._rde, daemon=True).start()
        self.ready = self.wait(lambda e: e["ev"] == "ready", 180)
        if not self.ready:
            raise RuntimeError("helper did not become ready: " + "\n".join(self.err[-10:]))

    def _rd(self):
        for raw in self.proc.stdout:
            try:
                o = json.loads(raw)
            except Exception:
                continue
            with self.cv:
                self.events.append((time.time() * 1000.0, o))
                self.cv.notify_all()

    def _rde(self):
        f = open(self.log_path, "w") if self.log_path else None
        for raw in self.proc.stderr:
            line = raw.decode("utf-8", "replace").rstrip()
            self.err.append(line)
            if f:
                f.write(line + "\n")
                f.flush()

    def send(self, obj):
        self.proc.stdin.write((json.dumps(obj) + "\n").encode())
        self.proc.stdin.flush()

    def wait(self, pred, timeout, since=0):
        end = time.time() + timeout
        with self.cv:
            while True:
                for i in range(since, len(self.events)):
                    if pred(self.events[i][1]):
                        return self.events[i][1]
                left = end - time.time()
                if left <= 0:
                    return None
                self.cv.wait(min(left, 0.1))

    def evs(self, **kw):
        with self.cv:
            return [(t, e) for t, e in self.events if all(e.get(k) == v for k, v in kw.items())]

    def close(self):
        try:
            self.send({"op": "shutdown"})
            self.proc.wait(5)
        except Exception:
            self.proc.kill()


def uptime():
    return subprocess.check_output(["uptime"]).decode().strip()


def loadavg():
    return os.getloadavg()


# ------------------------------------------------------------------------------------------------
# Audio helpers
# ------------------------------------------------------------------------------------------------
def read_wav(path):
    with wave.open(path, "rb") as w:
        sr, n, sw, ch = w.getframerate(), w.getnframes(), w.getsampwidth(), w.getnchannels()
        raw = w.readframes(n)
    assert sw == 2
    a = np.frombuffer(raw, "<i2").astype(np.float32) / 32768.0
    if ch > 1:
        a = a.reshape(-1, ch).mean(1)
    return a, sr


def write_wav(path, a, sr=SR):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    pcm = (np.clip(a, -1, 1) * 32767.0).astype("<i2")
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(pcm.tobytes())


def frame_rms(a, win=240):
    n = len(a) // win
    if n == 0:
        return np.array([np.sqrt(np.mean(a ** 2) + 1e-12)])
    f = a[: n * win].reshape(n, win)
    return np.sqrt((f ** 2).mean(1) + 1e-12)


def silence_edges(a, thresh_db=-42.0, ref=None):
    """(lead_ms, tail_ms, voiced_ms) using 10 ms frames; threshold relative to the file's 95th percentile frame level."""
    r = frame_rms(a, 240)
    db = 20 * np.log10(r)
    top = np.percentile(db, 95) if ref is None else ref
    voiced = np.where(db > top + (thresh_db + 0.0) * 0 + (-30.0))[0]  # within 30 dB of typical speech level
    if len(voiced) == 0:
        return len(a) / SR * 1000, 0.0, 0.0
    lead = voiced[0] * 10.0
    tail = (len(r) - 1 - voiced[-1]) * 10.0
    return lead, tail, (voiced[-1] - voiced[0] + 1) * 10.0


def trim_silence(a, keep_lead_ms=15, keep_tail_ms=40):
    lead, tail, _ = silence_edges(a)
    s = int(max(0, lead - keep_lead_ms) / 1000 * SR)
    e = len(a) - int(max(0, tail - keep_tail_ms) / 1000 * SR)
    return a[s:max(e, s + 1)]


def fade(a, ms=8):
    n = min(int(ms / 1000 * SR), len(a) // 2)
    a = a.copy()
    if n > 0:
        ramp = np.linspace(0, 1, n, dtype=np.float32)
        a[:n] *= ramp
        a[-n:] *= ramp[::-1]
    return a


def silence(ms):
    return np.zeros(int(ms / 1000 * SR), np.float32)


def f0_track(a, fmin=70, fmax=400, frame_ms=40, hop_ms=10):
    """Simple autocorrelation F0 (Hz or nan per frame). Voiced if normalised ACF peak > 0.45 and frame energy is speech-like."""
    fl, hp = int(SR * frame_ms / 1000), int(SR * hop_ms / 1000)
    out = []
    lo, hi = int(SR / fmax), int(SR / fmin)
    gate = np.percentile(20 * np.log10(frame_rms(a, hp)), 90) - 25 if len(a) > fl else 0
    for i in range(0, max(1, len(a) - fl), hp):
        x = a[i:i + fl]
        if len(x) < fl:
            break
        if 20 * np.log10(np.sqrt((x ** 2).mean() + 1e-12)) < gate:
            out.append(np.nan)
            continue
        x = x - x.mean()
        ac = np.correlate(x, x, "full")[fl - 1:]
        if ac[0] <= 0:
            out.append(np.nan)
            continue
        ac = ac / ac[0]
        seg = ac[lo:hi]
        k = int(np.argmax(seg))
        out.append(SR / (lo + k) if seg[k] > 0.45 else np.nan)
    return np.array(out)


def f0_median(a):
    f = f0_track(a)
    f = f[~np.isnan(f)]
    return float(np.median(f)) if len(f) else float("nan")


def semitones(a, b):
    return 12 * np.log2(b / a) if a and b and a > 0 and b > 0 else float("nan")


def db_rms(a):
    return float(20 * np.log10(np.sqrt((a ** 2).mean() + 1e-12))) if len(a) else float("nan")


# ------------------------------------------------------------------------------------------------
# STT through the scratch venv (mlx-whisper, cached mlx-community/whisper-large-v3-turbo weights, offline)
# ------------------------------------------------------------------------------------------------
def transcribe(paths):
    """-> {path: text}. One subprocess, model loaded once."""
    worker = os.path.join(HERE, "stt_worker.py")
    p = subprocess.run([STT_PY, worker] + list(paths), capture_output=True, env={**os.environ, "HF_HUB_OFFLINE": "1"}, timeout=3600)
    if p.returncode != 0:
        raise RuntimeError(p.stderr.decode()[-2000:])
    for line in reversed(p.stdout.decode().splitlines()):
        if line.startswith("{"):
            return json.loads(line)
    raise RuntimeError("no stt json: " + p.stdout.decode()[-500:])


def norm_words(t):
    t = t.lower().replace("-", " ")
    t = re.sub(r"[^a-z0-9' ]+", " ", t)
    return t.split()


def align(ref, hyp):
    """Levenshtein alignment -> (errors, ops list of (op, ref_idx, ref_word, hyp_word)). op in ok/sub/del/ins."""
    n, m = len(ref), len(hyp)
    d = np.zeros((n + 1, m + 1), int)
    d[:, 0] = range(n + 1)
    d[0, :] = range(m + 1)
    for i in range(1, n + 1):
        for j in range(1, m + 1):
            d[i, j] = min(d[i - 1, j] + 1, d[i, j - 1] + 1, d[i - 1, j - 1] + (ref[i - 1] != hyp[j - 1]))
    i, j, ops = n, m, []
    while i > 0 or j > 0:
        if i > 0 and j > 0 and d[i, j] == d[i - 1, j - 1] + (ref[i - 1] != hyp[j - 1]):
            ops.append(("ok" if ref[i - 1] == hyp[j - 1] else "sub", i - 1, ref[i - 1], hyp[j - 1]))
            i, j = i - 1, j - 1
        elif i > 0 and d[i, j] == d[i - 1, j] + 1:
            ops.append(("del", i - 1, ref[i - 1], None))
            i -= 1
        else:
            ops.append(("ins", min(i, n - 1), None, hyp[j - 1]))
            j -= 1
    ops.reverse()
    return int(d[n, m]), ops


def wer(ref_text, hyp_text):
    r, h = norm_words(ref_text), norm_words(hyp_text)
    e, ops = align(r, h)
    return e / max(1, len(r)), e, len(r), ops


def med_rng(xs, nd=0):
    xs = [x for x in xs if x is not None and not (isinstance(x, float) and np.isnan(x))]
    if not xs:
        return "n/a"
    f = f"{{:.{nd}f}}"
    return f"{f.format(float(np.median(xs)))} ({f.format(min(xs))}-{f.format(max(xs))})"
