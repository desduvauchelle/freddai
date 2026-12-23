//! Supervisor for the local text-to-speech helper (`apps/native/voice-tts/server.py`, MLX Qwen3-TTS).
//!
//! Opt-in only. At most one helper process; it is spawned by `warm`/`speak`, never at app start,
//! and killed on disable / release / app exit / idle. Newline-delimited JSON: commands on stdin,
//! events on stdout, logs on stderr. There is NO fallback to `say`: when the local voice cannot
//! speak, the call returns Err AND a `voice-local://notice` is emitted.

use super::call::Emit;
use super::settings;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex, MutexGuard, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

pub const MODEL: &str = "mlx-community/Qwen3-TTS-12Hz-0.6B-Base-8bit";
const SETUP_MARKER: &str = ".freddai-setup-ok";
const SLOW_START_MS: f64 = 2500.0;
const STDERR_TAIL: usize = 20;
/// Longest text one `synthesize` call accepts (the phone sends one sentence at a time).
pub const MAX_SYNTH_CHARS: usize = 1200;
/// Largest WAV the `local_speech` operation returns. 4 MiB = ~87 s of 24 kHz audio = ~5.6 MB base64, which stays
/// under the relay's 16 MB hex-ciphertext cap (companion_crypto::MAX_CIPHERTEXT) with room to spare.
pub const MAX_WAV_BYTES: usize = 4 * 1024 * 1024;
/// The headless instance (companion-server process) releases the helper after this long without a synth request.
const HEADLESS_IDLE: Duration = Duration::from_secs(180);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LocalVoice {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub attribution: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalVoiceStatus {
    pub enabled: bool,
    /// "missing" | "installing" | "ready" | "failed"
    pub setup: String,
    pub setup_step: Option<String>,
    pub setup_error: Option<String>,
    pub voice: Option<LocalVoice>,
    pub voices: Vec<LocalVoice>,
    /// "stopped" | "loading" | "ready" | "error"
    pub engine: String,
    pub engine_error: Option<String>,
}

#[derive(Clone)]
#[cfg_attr(not(test), allow(dead_code))]
pub enum Launch {
    /// venv python + bundled `server.py`; `bash setup.sh`.
    Bundled,
    /// Test injection: explicit program + args for the helper and for setup (tts dir appended).
    Custom {
        setup: (String, Vec<String>),
        server: (String, Vec<String>),
    },
}

#[derive(Clone)]
pub struct Config {
    pub launch: Launch,
    pub load_timeout: Duration,
    pub idle_timeout: Duration,
    /// `synthesize` waits `synth_base_timeout + synth_per_char * chars` for `synth_done` (the helper is killed on timeout).
    pub synth_base_timeout: Duration,
    pub synth_per_char: Duration,
}

impl Config {
    pub fn production() -> Self {
        Self {
            launch: Launch::Bundled,
            load_timeout: Duration::from_secs(60),
            idle_timeout: Duration::from_secs(600),
            synth_base_timeout: Duration::from_secs(30),
            synth_per_char: Duration::from_millis(50),
        }
    }
}

/// Result of one headless synthesis: a complete 24 kHz mono 16-bit WAV file.
#[derive(Debug, Clone)]
pub struct SynthResult {
    pub wav: Vec<u8>,
    pub audio_ms: f64,
    pub gen_ms: f64,
    /// How long the request waited for the helper (other chunks were being synthesised first).
    pub queue_wait_ms: u64,
}

/// A failed speech request. `code` is stable and machine-readable; `message` is for people.
#[derive(Debug, Clone, PartialEq)]
pub struct SpeechError {
    pub code: String,
    pub message: String,
}

impl SpeechError {
    fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
    /// The string a phone parses: `local_voice:<code>: <message>`.
    pub fn wire(&self) -> String {
        format!("local_voice:{}: {}", self.code, self.message)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeechStatus {
    pub available: bool,
    pub reason: Option<String>,
    pub voice: Option<LocalVoice>,
}

enum SynthMsg {
    Done { audio_ms: f64, gen_ms: f64 },
    Failed(String),
    Exited(String),
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Engine {
    Stopped,
    Loading,
    Ready,
    Error,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SetupState {
    Idle,
    Installing,
    Failed,
}

struct Proc {
    gen: u64,
    #[cfg_attr(not(test), allow(dead_code))]
    pid: u32,
    child: Child,
    stdin: Option<ChildStdin>,
    voice_id: String,
    tail: Arc<Mutex<VecDeque<String>>>,
    stderr_thread: Option<JoinHandle<()>>,
    spawned_at: Instant,
}

struct Inner {
    proc: Option<Proc>,
    engine: Engine,
    engine_error: Option<String>,
    queue: Vec<String>,
    speaking: bool,
    last_activity: Instant,
    gen: u64,
    setup: SetupState,
    setup_step: Option<String>,
    setup_error: Option<String>,
    last_status: Option<LocalVoiceStatus>,
    /// In-flight `synthesize` calls by request id (at most one: callers are serialised by `synth_gate`).
    synth_waiters: HashMap<String, mpsc::Sender<SynthMsg>>,
    /// Utterance that already got a `behind` notice (one per utterance).
    behind_notified: Option<String>,
}

static SYNTH_SEQ: AtomicU64 = AtomicU64::new(0);

pub struct Supervisor {
    root: PathBuf,
    emit: Emit,
    cfg: Config,
    inner: Mutex<Inner>,
    /// Serialises `synthesize` callers (one request in the helper at a time) and picks the next one by priority:
    /// newest reply first, lowest chunk `seq` within it, so a reply's first chunk is never stuck behind its own read-ahead.
    synth_gate: SynthGate,
}

/// Which request a synthesis caller is: the reply (utterance) it belongs to and its chunk number. Callers that do not
/// say (older clients) are FIFO among themselves and ahead of nothing newer.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct SynthTag {
    pub reply: Option<String>,
    pub seq: Option<u32>,
}

#[derive(Default)]
struct GateState {
    busy: bool,
    next_ticket: u64,
    next_rank: u64,
    /// First-arrival order of each reply id (newer replies have a larger number).
    reply_rank: HashMap<String, u64>,
    /// Waiting callers: (ticket, reply rank, seq).
    waiting: Vec<(u64, u64, u32)>,
}

/// A mutex that, when it is released, hands over to the waiting caller with the highest reply rank and then the
/// lowest `seq` (ties: arrival order). Untagged callers have rank 0 and seq 0, so they stay first come first served.
#[derive(Default)]
struct SynthGate {
    state: Mutex<GateState>,
    cv: Condvar,
}

struct SynthPermit<'a> {
    gate: &'a SynthGate,
}

impl Drop for SynthPermit<'_> {
    fn drop(&mut self) {
        lock(&self.gate.state).busy = false;
        self.gate.cv.notify_all();
    }
}

impl SynthGate {
    fn acquire(&self, tag: &SynthTag) -> (SynthPermit<'_>, Duration) {
        let started = Instant::now();
        let mut g = lock(&self.state);
        let ticket = g.next_ticket;
        g.next_ticket += 1;
        let rank = match &tag.reply {
            Some(r) => {
                let fresh = g.next_rank + 1;
                let rank = *g.reply_rank.entry(r.clone()).or_insert(fresh);
                g.next_rank = g.next_rank.max(rank);
                if g.reply_rank.len() > 64 {
                    // Keep the map small: forget the oldest replies.
                    let mut ranks: Vec<u64> = g.reply_rank.values().copied().collect();
                    ranks.sort_unstable();
                    let cut = ranks[ranks.len() - 32];
                    g.reply_rank.retain(|_, v| *v >= cut);
                }
                rank
            }
            None => 0,
        };
        let seq = tag.seq.unwrap_or(0);
        g.waiting.push((ticket, rank, seq));
        loop {
            if !g.busy {
                let best = g
                    .waiting
                    .iter()
                    .min_by(|a, b| b.1.cmp(&a.1).then(a.2.cmp(&b.2)).then(a.0.cmp(&b.0)))
                    .map(|w| w.0);
                if best == Some(ticket) {
                    g.busy = true;
                    g.waiting.retain(|w| w.0 != ticket);
                    return (SynthPermit { gate: self }, started.elapsed());
                }
            }
            g = self.cv.wait(g).unwrap_or_else(|e| e.into_inner());
        }
    }
}

/// Boundary kinds the helper understands for `speak.join`.
const JOINS: [&str; 4] = ["clause", "sentence", "paragraph", "item"];

/// One structured line per chunk phase (`sentence` = generation side, `played` = playback side) for the per-chunk timing trail in the
/// app log. Keys are the helper's own names; absent fields are omitted. The text is cut to 80 characters.
fn chunk_log_line(phase: &str, v: &Value) -> String {
    let mut out = format!("ev=local_tts_chunk phase={phase}");
    for k in [
        "utterance",
        "seq",
        "join",
        "chars",
        "queued_ms",
        "ttfa_ms",
        "gen_ms",
        "audio_ms",
        "rtf",
        "text_ts",
        "recv_ts",
        "trim_lead_ms",
        "trim_tail_ms",
        "play_start_ts",
        "play_end_ts",
        "gap_before_ms",
        "underrun",
        "underrun_ms",
        "text_to_audio_ms",
    ] {
        if !v[k].is_null() {
            out.push_str(&format!(" {k}={}", v[k]));
        }
    }
    if let Some(t) = v["text"].as_str() {
        let cut: String = t.chars().take(80).collect();
        out.push_str(&format!(" text={cut:?}"));
    }
    out
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

pub fn tts_dir(root: &Path) -> PathBuf {
    settings::voice_dir(root).join("tts")
}
fn voices_dir(root: &Path) -> PathBuf {
    tts_dir(root).join("voices")
}
fn venv_python(root: &Path) -> PathBuf {
    tts_dir(root).join("venv/bin/python")
}
fn setup_ready(root: &Path) -> bool {
    tts_dir(root).join("venv").join(SETUP_MARKER).is_file() && venv_python(root).is_file()
}
fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
}

const DUBLIN: &str = "irish-dublin-03";

fn presets() -> &'static [LocalVoice] {
    static PRESETS: OnceLock<Vec<LocalVoice>> = OnceLock::new();
    PRESETS.get_or_init(|| {
        serde_json::from_str(include_str!("../../../voice-tts/presets/catalog.json"))
            .expect("bundled voice catalog")
    })
}

/// disabled -> not_set_up -> no_voice, in that order. Pure reads, no notices.
fn check_preconditions(
    root: &Path,
    installing: bool,
    bundled: bool,
) -> Result<LocalVoice, (&'static str, String)> {
    let s = settings::load(root).map_err(|e| ("settings", e))?;
    if !s.local_voice_enabled {
        return Err((
            "disabled",
            "Local voice is turned off. Turn it on in Voice settings.".into(),
        ));
    }
    if !setup_ready(root) {
        return Err((
            "not_set_up",
            if installing {
                "Local voice setup is still running. Wait for it to finish."
            } else {
                "Local voice is not set up yet. Run the setup in Voice settings first."
            }
            .into(),
        ));
    }
    selected_voice(s.local_voice_id.as_deref(), &voice_options(root, bundled)).ok_or((
        "no_voice",
        "No local voice selected. Choose a voice in Voice settings.".into(),
    ))
}

pub fn list_voices(root: &Path) -> Vec<LocalVoice> {
    let Ok(rd) = std::fs::read_dir(voices_dir(root)) else {
        return vec![];
    };
    let mut out: Vec<LocalVoice> = rd
        .flatten()
        .filter_map(|e| {
            let dir = e.path();
            let id = e.file_name().to_string_lossy().to_string();
            if !valid_id(&id)
                || !dir.join("reference.wav").is_file()
                || !dir.join("reference.txt").is_file()
            {
                return None;
            }
            let mut v: LocalVoice =
                serde_json::from_slice(&std::fs::read(dir.join("voice.json")).ok()?).ok()?;
            v.id = id;
            Some(v)
        })
        .collect();
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

fn voice_options(root: &Path, bundled: bool) -> Vec<LocalVoice> {
    let mut voices = list_voices(root);
    if bundled {
        for preset in presets() {
            if !voices.iter().any(|v| v.id == preset.id) {
                voices.push(preset.clone());
            }
        }
    }
    voices
}

fn selected_voice(selected: Option<&str>, voices: &[LocalVoice]) -> Option<LocalVoice> {
    if let Some(id) = selected {
        return voices.iter().find(|v| v.id == id).cloned();
    }
    let mut imported = voices
        .iter()
        .filter(|v| !presets().iter().any(|p| p.id == v.id));
    let first = imported.next()?;
    imported.next().is_none().then(|| first.clone())
}

/// Bundled resource next to `Contents/MacOS`, env override, debug dev fallback (same rule as show_and_tell).
pub fn locate_helper_dir() -> Result<PathBuf, String> {
    let ok = |p: &PathBuf| p.join("server.py").is_file() && p.join("setup.sh").is_file();
    if let Some(p) = std::env::var_os("FREDDAI_VOICE_TTS_DIR")
        .map(PathBuf::from)
        .filter(|p| ok(p))
    {
        return Ok(p);
    }
    let bundled = std::env::current_exe()
        .ok()
        .and_then(|exe| {
            let contents = exe.parent()?.parent()?.to_path_buf();
            (contents.file_name()? == "Contents").then(|| contents.join("Resources/voice-tts"))
        })
        .into_iter();
    let dev = std::iter::once(Path::new(env!("CARGO_MANIFEST_DIR")).join("../voice-tts"))
        .filter(|_| cfg!(debug_assertions));
    bundled.chain(dev).find(|p| ok(p)).ok_or_else(|| {
        "The local voice helper files (voice-tts) were not found in the app bundle".to_string()
    })
}

fn terminate(mut p: Proc) {
    if let Some(mut si) = p.stdin.take() {
        let _ = si.write_all(b"{\"op\":\"shutdown\"}\n");
        let _ = si.flush();
        drop(si);
    }
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        match p.child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = p.child.kill();
                let _ = p.child.wait();
                break;
            }
        }
    }
}

type StartErr = (&'static str, String);

impl Supervisor {
    pub fn new(root: PathBuf, emit: Emit, cfg: Config) -> Arc<Self> {
        Arc::new(Self {
            root,
            emit,
            cfg,
            inner: Mutex::new(Inner {
                proc: None,
                engine: Engine::Stopped,
                engine_error: None,
                queue: vec![],
                speaking: false,
                last_activity: Instant::now(),
                gen: 0,
                setup: SetupState::Idle,
                setup_step: None,
                setup_error: None,
                last_status: None,
                synth_waiters: HashMap::new(),
                behind_notified: None,
            }),
            synth_gate: SynthGate::default(),
        })
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn pid(&self) -> Option<u32> {
        lock(&self.inner).proc.as_ref().map(|p| p.pid)
    }

    // ---- status / notices -------------------------------------------------------------

    fn bundled_voices(&self) -> bool {
        cfg!(target_os = "macos") && matches!(self.cfg.launch, Launch::Bundled)
    }

    pub fn status(&self) -> LocalVoiceStatus {
        let s = settings::load(&self.root).unwrap_or_else(|e| {
            eprintln!("voice.local_tts.settings_load_failed error={e}");
            Default::default()
        });
        let voices = voice_options(&self.root, self.bundled_voices());
        let g = lock(&self.inner);
        let setup = if g.setup == SetupState::Installing {
            "installing"
        } else if setup_ready(&self.root) {
            "ready"
        } else if g.setup == SetupState::Failed {
            "failed"
        } else {
            "missing"
        };
        LocalVoiceStatus {
            enabled: s.local_voice_enabled,
            setup: setup.into(),
            setup_step: if g.setup == SetupState::Installing {
                g.setup_step.clone()
            } else {
                None
            },
            setup_error: if setup == "failed" {
                g.setup_error.clone()
            } else {
                None
            },
            voice: selected_voice(s.local_voice_id.as_deref(), &voices),
            voices,
            engine: match g.engine {
                Engine::Stopped => "stopped",
                Engine::Loading => "loading",
                Engine::Ready => "ready",
                Engine::Error => "error",
            }
            .into(),
            engine_error: g.engine_error.clone(),
        }
    }

    /// Emits `voice-local://status` when it differs from the last one sent. Never call with the inner lock held.
    fn emit_status(&self) {
        let st = self.status();
        {
            let mut g = lock(&self.inner);
            if g.last_status.as_ref() == Some(&st) {
                return;
            }
            g.last_status = Some(st.clone());
        }
        (self.emit)(
            "voice-local://status",
            serde_json::to_value(&st).unwrap_or(Value::Null),
        );
    }

    /// Logs a structured line and emits `voice-local://notice`. Does not touch the inner lock.
    fn notice(&self, level: &str, code: &str, message: &str) {
        eprintln!("ev=local_tts_notice code={code} level={level} message={message:?}");
        (self.emit)(
            "voice-local://notice",
            json!({ "level": level, "code": code, "message": message }),
        );
    }

    fn fail(&self, code: &str, message: String) -> String {
        self.notice("error", code, &message);
        message
    }

    // ---- preconditions ------------------------------------------------------------------

    /// Silent precondition check shared by speak/warm/synthesize/status. Err = (code, message).
    fn check_runnable(&self) -> Result<LocalVoice, (&'static str, String)> {
        let installing = lock(&self.inner).setup == SetupState::Installing;
        check_preconditions(&self.root, installing, self.bundled_voices())
    }

    fn require_runnable(&self) -> Result<LocalVoice, String> {
        self.check_runnable()
            .map_err(|(code, msg)| self.fail(code, msg))
    }

    // ---- process lifecycle ----------------------------------------------------------------

    fn server_command(&self, voice: &LocalVoice) -> Result<(String, Vec<String>), StartErr> {
        match &self.cfg.launch {
            Launch::Custom { server, .. } => Ok(server.clone()),
            Launch::Bundled => {
                let dir = locate_helper_dir().map_err(|e| ("helper_missing", e))?;
                let imported = voices_dir(&self.root).join(&voice.id);
                let vdir = if !imported.join("voice.json").is_file()
                    && presets().iter().any(|preset| preset.id == voice.id)
                {
                    dir.join("presets").join(&voice.id)
                } else {
                    imported
                };
                let mut args = vec![
                    // Imports must never create __pycache__ inside the signed app bundle.
                    "-B".into(),
                    dir.join("server.py").to_string_lossy().to_string(),
                    "--model".into(),
                    MODEL.into(),
                    "--ref-audio".into(),
                    vdir.join("reference.wav").to_string_lossy().to_string(),
                    "--ref-text-file".into(),
                    vdir.join("reference.txt").to_string_lossy().to_string(),
                ];
                if let Some(tee) =
                    std::env::var_os("FREDDAI_VOICE_TTS_TEE_DIR").filter(|v| !v.is_empty())
                {
                    args.push("--tee-dir".into());
                    args.push(tee.to_string_lossy().to_string());
                }
                Ok((venv_python(&self.root).to_string_lossy().to_string(), args))
            }
        }
    }

    fn start_locked(self: &Arc<Self>, g: &mut Inner, voice: &LocalVoice) -> Result<(), StartErr> {
        let (program, args) = self.server_command(voice)?;
        let mut child = Command::new(&program)
            .args(&args)
            .env("PYTHONUNBUFFERED", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| {
                (
                    "spawn_failed",
                    format!("Could not start the local voice helper ({program}): {e}"),
                )
            })?;
        g.gen += 1;
        let gen = g.gen;
        let pid = child.id();
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let tail = Arc::new(Mutex::new(VecDeque::new()));
        let stderr_thread = stderr.map(|se| {
            let tail = tail.clone();
            std::thread::Builder::new()
                .name("local-tts-stderr".into())
                .spawn(move || {
                    for line in BufReader::new(se).lines().map_while(Result::ok) {
                        eprintln!("local_tts: {line}");
                        let mut t = lock(&tail);
                        t.push_back(line);
                        while t.len() > STDERR_TAIL {
                            t.pop_front();
                        }
                    }
                })
                .expect("spawn stderr thread")
        });
        if let Some(so) = stdout {
            let me = self.clone();
            std::thread::Builder::new()
                .name("local-tts-stdout".into())
                .spawn(move || {
                    for line in BufReader::new(so).lines().map_while(Result::ok) {
                        me.handle_line(gen, &line);
                    }
                    me.on_exit(gen);
                })
                .expect("spawn stdout thread");
        }
        let me = self.clone();
        std::thread::Builder::new()
            .name("local-tts-watch".into())
            .spawn(move || me.watch(gen))
            .expect("spawn watcher");
        g.proc = Some(Proc {
            gen,
            pid,
            child,
            stdin,
            voice_id: voice.id.clone(),
            tail,
            stderr_thread,
            spawned_at: Instant::now(),
        });
        g.engine = Engine::Loading;
        g.engine_error = None;
        g.last_activity = Instant::now();
        eprintln!("ev=local_tts_spawn pid={pid} voice={}", voice.id);
        Ok(())
    }

    /// Takes the process out and resets state. Returns (process, was_speaking).
    fn detach(g: &mut Inner, engine: Engine, error: Option<String>) -> (Option<Proc>, bool) {
        let p = g.proc.take();
        g.engine = engine;
        g.engine_error = error;
        g.queue.clear();
        for (_, tx) in g.synth_waiters.drain() {
            let _ = tx.send(SynthMsg::Exited(
                "The local voice helper stopped while it was synthesising".into(),
            ));
        }
        (p, std::mem::take(&mut g.speaking))
    }

    fn kill_helper(&self) {
        let (p, was) = Self::detach(&mut lock(&self.inner), Engine::Stopped, None);
        if let Some(p) = p {
            terminate(p);
        }
        if was {
            (self.emit)("voice-tts://end", json!({ "interrupted": true }));
        }
        self.emit_status();
    }

    fn write_line(g: &mut Inner, line: &str) -> Result<(), String> {
        let si = g
            .proc
            .as_mut()
            .and_then(|p| p.stdin.as_mut())
            .ok_or("The local voice helper is not running")?;
        si.write_all(line.as_bytes())
            .and_then(|_| si.write_all(b"\n"))
            .and_then(|_| si.flush())
            .map_err(|e| format!("Could not talk to the local voice helper: {e}"))
    }

    fn handle_line(&self, gen: u64, line: &str) {
        let line = line.trim();
        if line.is_empty() {
            return;
        }
        let Ok(v) = serde_json::from_str::<Value>(line) else {
            eprintln!("local_tts: unparsable stdout line: {line}");
            return;
        };
        let mut g = lock(&self.inner);
        if g.proc.as_ref().map(|p| p.gen) != Some(gen) {
            return;
        }
        g.last_activity = Instant::now();
        let mut dirty = false;
        match v["ev"].as_str().unwrap_or("") {
            "ready" => {
                g.engine = Engine::Ready;
                g.engine_error = None;
                dirty = true;
                eprintln!(
                    "ev=local_tts_ready load_ms={} warmup_ms={}",
                    v["load_ms"], v["warmup_ms"]
                );
                for l in std::mem::take(&mut g.queue) {
                    if let Err(e) = Self::write_line(&mut g, &l) {
                        self.notice("error", "write_failed", &e);
                        break;
                    }
                }
            }
            "start" => {
                g.speaking = true;
                (self.emit)("voice-tts://start", json!({ "utterance": v["utterance"] }));
            }
            "end" => {
                g.speaking = false;
                (self.emit)(
                    "voice-tts://end",
                    json!({ "utterance": v["utterance"], "interrupted": v["reason"].as_str() == Some("stopped") }),
                );
            }
            "sentence" => {
                eprintln!("{}", chunk_log_line("sentence", &v));
                (self.emit)(
                    "voice-local://sentence",
                    json!({ "utterance": v["utterance"], "seq": v["seq"], "ttfaMs": v["ttfa_ms"], "genMs": v["gen_ms"], "audioMs": v["audio_ms"], "rtf": v["rtf"], "queuedMs": v["queued_ms"] }),
                );
                let wait =
                    v["ttfa_ms"].as_f64().unwrap_or(0.0) + v["queued_ms"].as_f64().unwrap_or(0.0);
                if wait > SLOW_START_MS {
                    self.notice(
                        "warn",
                        "slow_start",
                        &format!(
                            "Local voice is slow: {:.1} s before speaking",
                            wait / 1000.0
                        ),
                    );
                }
            }
            "played" => {
                eprintln!("{}", chunk_log_line("played", &v));
                (self.emit)(
                    "voice-local://played",
                    json!({
                        "utterance": v["utterance"], "seq": v["seq"], "playStartTs": v["play_start_ts"], "playEndTs": v["play_end_ts"],
                        "gapBeforeMs": v["gap_before_ms"], "underrun": v["underrun"], "underrunMs": v["underrun_ms"],
                        "trimLeadMs": v["trim_lead_ms"], "trimTailMs": v["trim_tail_ms"], "textToAudioMs": v["text_to_audio_ms"],
                        "join": v["join"], "chars": v["chars"], "queuedMs": v["queued_ms"], "ttfaMs": v["ttfa_ms"], "genMs": v["gen_ms"],
                        "audioMs": v["audio_ms"], "rtf": v["rtf"],
                    }),
                );
            }
            "behind" => {
                let utt = v["utterance"].as_str().unwrap_or("").to_string();
                eprintln!(
                    "ev=local_tts_behind utterance={utt} seq={} rtf={} delay_ms={}",
                    v["seq"], v["rtf"], v["delay_ms"]
                );
                if g.behind_notified.as_deref() != Some(utt.as_str()) {
                    g.behind_notified = Some(utt);
                    let secs = v["delay_ms"].as_f64().unwrap_or(0.0) / 1000.0;
                    self.notice(
                        "warn",
                        "behind",
                        &format!("Local voice is running behind: paused {secs:.1} s"),
                    );
                }
            }
            "underrun" => {
                let gap = v["gap_ms"].as_f64().unwrap_or(0.0);
                self.notice(
                    "warn",
                    "underrun",
                    &format!("Local voice stuttered: audio ran dry for {gap:.0} ms"),
                );
            }
            "synth_done" => {
                if let Some(tx) = v["id"].as_str().and_then(|id| g.synth_waiters.remove(id)) {
                    let _ = tx.send(SynthMsg::Done {
                        audio_ms: v["audio_ms"].as_f64().unwrap_or(0.0),
                        gen_ms: v["gen_ms"].as_f64().unwrap_or(0.0),
                    });
                } else {
                    eprintln!("ev=local_tts_synth_orphan id={}", v["id"]);
                }
            }
            "synth_cancelled" => {
                if let Some(tx) = v["id"].as_str().and_then(|id| g.synth_waiters.remove(id)) {
                    let _ = tx.send(SynthMsg::Failed("The synthesis was cancelled".into()));
                }
            }
            "error" => {
                let code = v["code"].as_str().unwrap_or("helper_error").to_string();
                let msg = v["message"]
                    .as_str()
                    .unwrap_or("The local voice helper reported an error")
                    .to_string();
                if let Some(tx) = v["id"].as_str().and_then(|id| g.synth_waiters.remove(id)) {
                    let _ = tx.send(SynthMsg::Failed(msg.clone()));
                }
                self.notice("error", &code, &msg);
            }
            _ => {}
        }
        drop(g);
        if dirty {
            self.emit_status();
        }
    }

    /// Stdout closed: if this is still the current process nobody asked it to die.
    fn on_exit(&self, gen: u64) {
        let (p, was) = {
            let mut g = lock(&self.inner);
            if g.proc.as_ref().map(|p| p.gen) != Some(gen) {
                return;
            }
            Self::detach(
                &mut g,
                Engine::Error,
                Some("The local voice helper stopped".into()),
            )
        };
        let Some(mut p) = p else { return };
        let deadline = Instant::now() + Duration::from_secs(2);
        let status = loop {
            match p.child.try_wait() {
                Ok(Some(s)) => break s.to_string(),
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(20))
                }
                _ => {
                    let _ = p.child.kill();
                    break p
                        .child
                        .wait()
                        .map(|s| s.to_string())
                        .unwrap_or_else(|e| format!("unknown: {e}"));
                }
            }
        };
        if let Some(t) = p.stderr_thread.take() {
            let _ = t.join();
        }
        let tail: Vec<String> = lock(&p.tail).iter().rev().take(5).rev().cloned().collect();
        let msg = format!(
            "The local voice helper stopped unexpectedly ({status}){}",
            if tail.is_empty() {
                String::new()
            } else {
                format!(". Last log lines: {}", tail.join(" | "))
            }
        );
        {
            let mut g = lock(&self.inner);
            if g.proc.is_none() && g.engine == Engine::Error {
                g.engine_error = Some(msg.clone());
            }
        }
        self.notice("error", "helper_exited", &msg);
        if was {
            (self.emit)("voice-tts://end", json!({ "interrupted": true }));
        }
        self.emit_status();
    }

    /// Per-process watcher: load timeout and idle release.
    fn watch(&self, gen: u64) {
        let poll = Duration::from_millis(50);
        loop {
            std::thread::sleep(poll);
            let action = {
                let mut g = lock(&self.inner);
                let Some(p) = g.proc.as_ref().filter(|p| p.gen == gen) else {
                    return;
                };
                if g.engine == Engine::Loading && p.spawned_at.elapsed() > self.cfg.load_timeout {
                    let msg = format!(
                        "The local voice did not become ready within {} s, so it was stopped",
                        self.cfg.load_timeout.as_secs().max(1)
                    );
                    Some((
                        "error",
                        "load_timeout",
                        msg.clone(),
                        Self::detach(&mut g, Engine::Error, Some(msg)),
                    ))
                } else if g.engine == Engine::Ready
                    && !g.speaking
                    && g.synth_waiters.is_empty()
                    && g.last_activity.elapsed() > self.cfg.idle_timeout
                {
                    let msg = "Local voice was idle for a while and was released to free memory. It restarts on the next use.".to_string();
                    Some((
                        "warn",
                        "idle_released",
                        msg,
                        Self::detach(&mut g, Engine::Stopped, None),
                    ))
                } else {
                    None
                }
            };
            if let Some((level, code, msg, (p, was))) = action {
                if let Some(p) = p {
                    terminate(p);
                }
                self.notice(level, code, &msg);
                if was {
                    (self.emit)("voice-tts://end", json!({ "interrupted": true }));
                }
                self.emit_status();
                return;
            }
        }
    }

    fn ensure_running(self: &Arc<Self>, voice: &LocalVoice) -> Result<(), String> {
        let started = {
            let mut g = lock(&self.inner);
            if let Some(proc) = &g.proc {
                if proc.voice_id == voice.id {
                    return Ok(());
                }
                if g.speaking || !g.queue.is_empty() || !g.synth_waiters.is_empty() {
                    return Err("The voice is still in use. Try again after playback ends.".into());
                }
                if let Some(proc) = Self::detach(&mut g, Engine::Stopped, None).0 {
                    terminate(proc);
                }
            }
            self.start_locked(&mut g, voice).map_err(|(code, msg)| {
                g.engine = Engine::Error;
                g.engine_error = Some(msg.clone());
                (code, msg)
            })
        };
        match started {
            Ok(()) => {
                self.emit_status();
                Ok(())
            }
            Err((code, msg)) => {
                self.notice("error", code, &msg);
                self.emit_status();
                Err(msg)
            }
        }
    }

    // ---- commands -------------------------------------------------------------------------

    pub fn set_enabled(&self, enabled: bool) -> Result<LocalVoiceStatus, String> {
        settings::modify(&self.root, |s| {
            s.local_voice_enabled = enabled;
            Ok(())
        })?;
        if !enabled {
            self.kill_helper();
        }
        self.emit_status();
        Ok(self.status())
    }

    pub fn warm(self: &Arc<Self>) -> Result<(), String> {
        let voice = self.require_runnable()?;
        self.ensure_running(&voice)
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn speak(self: &Arc<Self>, utterance: &str, seq: u32, text: &str) -> Result<(), String> {
        self.speak_with(utterance, seq, text, None, None)
    }

    /// `join` = kind of boundary BEFORE this chunk (`clause|sentence|paragraph|item`, helper default `sentence`, ignored for seq 0);
    /// `text_ts` = epoch ms when the text became speakable (helper reports `text_to_audio_ms` against it).
    pub fn speak_with(
        self: &Arc<Self>,
        utterance: &str,
        seq: u32,
        text: &str,
        join: Option<&str>,
        text_ts: Option<f64>,
    ) -> Result<(), String> {
        if text.trim().is_empty() {
            return Err("Nothing to speak".into());
        }
        if let Some(j) = join {
            if !JOINS.contains(&j) {
                return Err(format!(
                    "Invalid `join` {j:?}: expected one of {}",
                    JOINS.join(", ")
                ));
            }
        }
        if text_ts.is_some_and(|t| !t.is_finite()) {
            return Err("Invalid `textTs`: expected a finite number of epoch milliseconds".into());
        }
        let voice = self.require_runnable()?;
        self.ensure_running(&voice)?;
        let mut cmd = json!({ "op": "speak", "utterance": utterance, "seq": seq, "text": text });
        if let Some(j) = join {
            cmd["join"] = json!(j);
        }
        if let Some(t) = text_ts {
            cmd["text_ts"] = json!(t);
        }
        let line = cmd.to_string();
        let res = {
            let mut g = lock(&self.inner);
            g.last_activity = Instant::now();
            if g.proc.as_ref().is_none_or(|proc| proc.voice_id != voice.id) {
                Err("The local voice changed before it could speak".to_string())
            } else if g.engine == Engine::Ready {
                Self::write_line(&mut g, &line)
            } else {
                g.queue.push(line);
                Ok(())
            }
        };
        res.map_err(|e| self.fail("write_failed", e))
    }

    fn speech_fail(&self, code: &str, message: impl Into<String>) -> SpeechError {
        let message = message.into();
        self.notice("error", code, &message);
        SpeechError::new(code, message)
    }

    pub fn speech_status(&self) -> SpeechStatus {
        match self.check_runnable() {
            Ok(v) => SpeechStatus {
                available: true,
                reason: None,
                voice: Some(v),
            },
            Err((code, _)) => SpeechStatus {
                available: false,
                reason: Some(code.to_string()),
                voice: None,
            },
        }
    }

    /// Renders `text` to a WAV on the host. Blocking; concurrent callers queue behind each other. Never falls back
    /// to another voice: every failure is a notice (logged as `ev=local_tts_notice`) and a coded `SpeechError`.
    pub fn synthesize(self: &Arc<Self>, text: &str) -> Result<SynthResult, SpeechError> {
        self.synthesize_tagged(text, &SynthTag::default())
    }

    /// `synthesize` for a reply chunk: while several requests wait, the one with the lowest `seq` of the newest reply goes first.
    pub fn synthesize_tagged(
        self: &Arc<Self>,
        text: &str,
        tag: &SynthTag,
    ) -> Result<SynthResult, SpeechError> {
        let text = text.trim();
        if text.is_empty() {
            return Err(self.speech_fail("empty_text", "There is no text to speak"));
        }
        let chars = text.chars().count();
        if chars > MAX_SYNTH_CHARS {
            return Err(self.speech_fail(
                "text_too_long",
                format!("The text is {chars} characters; the limit is {MAX_SYNTH_CHARS}"),
            ));
        }
        let (_gate, queue_wait) = self.synth_gate.acquire(tag);
        let queue_wait_ms = queue_wait.as_millis() as u64;
        let voice = self
            .check_runnable()
            .map_err(|(code, msg)| self.speech_fail(code, msg))?;
        let tmp = tts_dir(&self.root).join("tmp");
        if lock(&self.inner).proc.is_none() {
            let _ = std::fs::remove_dir_all(&tmp); // leftovers from a crashed run
        }
        std::fs::create_dir_all(&tmp).map_err(|e| {
            self.speech_fail(
                "synth_failed",
                format!("Could not create {}: {e}", tmp.display()),
            )
        })?;
        self.ensure_running(&voice)
            .map_err(|m| SpeechError::new("synth_failed", m))?;
        lock(&self.inner).last_activity = Instant::now();

        // Wait for the model to be ready (a cold start loads the model).
        let ready_deadline = Instant::now() + self.cfg.load_timeout + Duration::from_secs(5);
        loop {
            {
                let g = lock(&self.inner);
                if g.proc.is_none() {
                    let m = g
                        .engine_error
                        .clone()
                        .unwrap_or_else(|| "The local voice helper is not running".into());
                    drop(g);
                    return Err(self.speech_fail("helper_exited", m));
                }
                if g.engine == Engine::Ready {
                    break;
                }
            }
            if Instant::now() > ready_deadline {
                self.kill_helper();
                return Err(self.speech_fail(
                    "synth_timeout",
                    "The local voice did not become ready in time, so it was stopped",
                ));
            }
            std::thread::sleep(Duration::from_millis(20));
        }

        let n = SYNTH_SEQ.fetch_add(1, Ordering::Relaxed);
        let id = format!("synth-{}-{n}", std::process::id());
        let path = tmp.join(format!("{id}.wav"));
        let line = json!({ "op": "synth", "id": id, "text": text, "path": path.to_string_lossy() })
            .to_string();
        let (tx, rx) = mpsc::channel();
        {
            let mut g = lock(&self.inner);
            if g.proc.as_ref().is_none_or(|proc| proc.voice_id != voice.id)
                || g.engine != Engine::Ready
            {
                drop(g);
                return Err(self.speech_fail(
                    "helper_exited",
                    "The local voice helper stopped before it could synthesise",
                ));
            }
            g.synth_waiters.insert(id.clone(), tx);
            g.last_activity = Instant::now();
            if let Err(e) = Self::write_line(&mut g, &line) {
                g.synth_waiters.remove(&id);
                drop(g);
                return Err(self.speech_fail("helper_exited", e));
            }
        }
        let wait = self.cfg.synth_base_timeout + self.cfg.synth_per_char * chars as u32;
        let msg = rx.recv_timeout(wait);
        lock(&self.inner).synth_waiters.remove(&id);
        let cleanup = || {
            let _ = std::fs::remove_file(&path);
        };
        match msg {
            Ok(SynthMsg::Done { audio_ms, gen_ms }) => {
                let wav = std::fs::read(&path);
                cleanup();
                match wav {
                    Ok(mut wav) if !wav.is_empty() => {
                        // Level the reply for a phone loudspeaker (one pass, per-reply consistent gain); the debug recording below stores what is actually sent.
                        let lv =
                            crate::voice::loudness::normalize_wav(&mut wav, tag.reply.as_deref());
                        eprintln!("ev=local_tts_normalize id={id} applied={} reason={} lufs_in={} gain_db={:.1} peak_in_dbfs={:.1} peak_out_dbfs={:.1} ms={:.1}", lv.applied, lv.reason, lv.lufs_in.map(|l| format!("{l:.1}")).unwrap_or_else(|| "-".into()), lv.gain_db, lv.peak_in_dbfs, lv.peak_out_dbfs, lv.ms);
                        eprintln!("ev=local_tts_synth id={id} chars={chars} audio_ms={audio_ms} gen_ms={gen_ms} bytes={} reply={} seq={} queue_wait_ms={queue_wait_ms}", wav.len(), tag.reply.as_deref().unwrap_or("-"), tag.seq.map(|s| s.to_string()).unwrap_or_else(|| "-".into()));
                        crate::voice::call_debug::tts_synth(
                            text,
                            tag.reply.as_deref(),
                            tag.seq,
                            &wav,
                            audio_ms as u64,
                            gen_ms as u64,
                            queue_wait_ms as u64,
                        );
                        lock(&self.inner).last_activity = Instant::now();
                        Ok(SynthResult {
                            wav,
                            audio_ms,
                            gen_ms,
                            queue_wait_ms,
                        })
                    }
                    Ok(_) => Err(self.speech_fail(
                        "synth_failed",
                        "The local voice produced an empty audio file",
                    )),
                    Err(e) => Err(self.speech_fail(
                        "synth_failed",
                        format!("The synthesised audio could not be read: {e}"),
                    )),
                }
            }
            Ok(SynthMsg::Failed(m)) => {
                cleanup();
                Err(self.speech_fail("synth_failed", m))
            }
            Ok(SynthMsg::Exited(m)) => {
                cleanup();
                Err(self.speech_fail("helper_exited", m))
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                self.kill_helper();
                cleanup();
                Err(self.speech_fail(
                    "synth_timeout",
                    format!(
                        "The local voice did not finish within {} s, so it was stopped",
                        wait.as_secs().max(1)
                    ),
                ))
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                cleanup();
                Err(self.speech_fail(
                    "helper_exited",
                    "The local voice helper stopped while it was synthesising",
                ))
            }
        }
    }

    pub fn finish(&self, utterance: &str) -> Result<(), String> {
        let line = json!({ "op": "finish", "utterance": utterance }).to_string();
        let res = {
            let mut g = lock(&self.inner);
            if g.proc.is_none() {
                return Ok(());
            }
            g.last_activity = Instant::now();
            if g.engine == Engine::Ready {
                Self::write_line(&mut g, &line)
            } else {
                g.queue.push(line);
                Ok(())
            }
        };
        res.map_err(|e| self.fail("write_failed", e))
    }

    /// Barge-in: drops anything queued and tells a ready helper to stop.
    pub fn stop(&self) -> Result<(), String> {
        let res = {
            let mut g = lock(&self.inner);
            g.queue.clear();
            g.last_activity = Instant::now();
            if g.proc.is_some() && g.engine == Engine::Ready {
                Self::write_line(&mut g, r#"{"op":"stop"}"#)
            } else {
                Ok(())
            }
        };
        res.map_err(|e| self.fail("write_failed", e))
    }

    pub fn stop_utterance(&self, id: &str) -> Result<(), String> {
        let mut g = lock(&self.inner);
        g.queue.retain(|line| {
            serde_json::from_str::<serde_json::Value>(line)
                .ok()
                .and_then(|value| value["utterance"].as_str().map(|s| s == id))
                != Some(true)
        });
        if g.proc.is_some() && g.engine == Engine::Ready {
            Self::write_line(&mut g, &json!({"op":"stop","utterance":id}).to_string())?;
        }
        Ok(())
    }

    pub fn release(&self) {
        self.kill_helper();
    }

    pub fn select_voice(&self, id: &str) -> Result<LocalVoice, String> {
        if crate::call_presence::any_active(&self.root) {
            return Err("End the active call before changing Freddy’s voice.".into());
        }
        let voice = voice_options(&self.root, self.bundled_voices())
            .into_iter()
            .find(|v| v.id == id)
            .ok_or_else(|| format!("Unknown local voice \"{id}\""))?;
        {
            let mut g = lock(&self.inner);
            if g.speaking || !g.queue.is_empty() || !g.synth_waiters.is_empty() {
                return Err("End playback before changing Freddy’s voice.".into());
            }
            settings::modify(&self.root, |s| {
                s.local_voice_id = Some(id.to_string());
                Ok(())
            })?;
            if g.proc.as_ref().is_some_and(|p| p.voice_id != id) {
                if let Some(proc) = Self::detach(&mut g, Engine::Stopped, None).0 {
                    terminate(proc);
                }
            }
        }
        self.emit_status();
        Ok(voice)
    }

    pub fn import_voice(
        &self,
        wav_path: &str,
        transcript: &str,
        name: &str,
        attribution: &str,
    ) -> Result<LocalVoice, String> {
        let wav = Path::new(wav_path);
        if !wav.is_file() {
            return Err(format!("Reference audio not found: {wav_path}"));
        }
        let transcript = transcript.trim();
        if transcript.is_empty() {
            return Err("The transcript of the reference audio is required".into());
        }
        let name = {
            let n = name.trim();
            if n.is_empty() {
                wav.file_stem()
                    .map(|s| s.to_string_lossy().to_string())
                    .unwrap_or_default()
            } else {
                n.to_string()
            }
        };
        let mut slug: String = name
            .to_lowercase()
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
            .collect();
        slug = slug
            .split('-')
            .filter(|p| !p.is_empty())
            .collect::<Vec<_>>()
            .join("-");
        slug.truncate(48);
        let slug = slug.trim_matches('-').to_string();
        let base = if slug.is_empty() {
            "voice".to_string()
        } else {
            slug
        };
        let vdir = voices_dir(&self.root);
        std::fs::create_dir_all(&vdir)
            .map_err(|e| format!("Could not create the voices folder: {e}"))?;
        let (id, dir) = (1..)
            .map(|n| {
                if n == 1 {
                    base.clone()
                } else {
                    format!("{base}-{n}")
                }
            })
            .map(|id| (vdir.join(&id), id))
            .find(|(d, id)| !d.exists() && !presets().iter().any(|preset| preset.id == *id))
            .map(|(d, id)| (id, d))
            .expect("infinite range");
        let voice = LocalVoice {
            id: id.clone(),
            name,
            attribution: attribution.trim().to_string(),
        };
        let write = || -> Result<(), String> {
            std::fs::create_dir_all(&dir)
                .map_err(|e| format!("Could not create the voice folder: {e}"))?;
            std::fs::copy(wav, dir.join("reference.wav"))
                .map_err(|e| format!("Could not read the reference audio: {e}"))?;
            std::fs::write(dir.join("reference.txt"), transcript)
                .map_err(|e| format!("Could not save the transcript: {e}"))?;
            let json = serde_json::to_vec_pretty(&voice).map_err(|e| e.to_string())?;
            std::fs::write(dir.join("voice.json"), json)
                .map_err(|e| format!("Could not save the voice details: {e}"))
        };
        if let Err(e) = write() {
            let _ = std::fs::remove_dir_all(&dir);
            return Err(e);
        }
        self.select_voice(&id)
    }

    pub fn setup(self: &Arc<Self>) -> Result<(), String> {
        let tts = tts_dir(&self.root);
        let (program, mut args) = match &self.cfg.launch {
            Launch::Custom { setup, .. } => setup.clone(),
            Launch::Bundled => {
                let dir = locate_helper_dir().map_err(|e| self.fail("helper_missing", e))?;
                (
                    "bash".to_string(),
                    vec![dir.join("setup.sh").to_string_lossy().to_string()],
                )
            }
        };
        args.push(tts.to_string_lossy().to_string());
        {
            let mut g = lock(&self.inner);
            if g.setup == SetupState::Installing {
                return Err("Local voice setup is already running".into());
            }
            g.setup = SetupState::Installing;
            g.setup_step = Some("starting".into());
            g.setup_error = None;
        }
        let fail_early = |me: &Arc<Self>, msg: String| {
            {
                let mut g = lock(&me.inner);
                g.setup = SetupState::Failed;
                g.setup_error = Some(msg.clone());
            }
            me.notice("error", "setup_failed", &msg);
            me.emit_status();
            msg
        };
        if let Err(e) = std::fs::create_dir_all(&tts) {
            return Err(fail_early(
                self,
                format!("Could not create {}: {e}", tts.display()),
            ));
        }
        let mut child = match Command::new(&program)
            .args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                return Err(fail_early(
                    self,
                    format!("Could not run the local voice setup ({program}): {e}"),
                ))
            }
        };
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let me = self.clone();
        std::thread::Builder::new()
            .name("local-tts-setup".into())
            .spawn(move || {
                let err_tail = Arc::new(Mutex::new(VecDeque::<String>::new()));
                let et = err_tail.clone();
                let err_thread = stderr.map(|se| {
                    std::thread::spawn(move || {
                        for line in BufReader::new(se).lines().map_while(Result::ok) {
                            eprintln!("local_tts_setup: {line}");
                            let mut t = lock(&et);
                            t.push_back(line);
                            while t.len() > STDERR_TAIL {
                                t.pop_front();
                            }
                        }
                    })
                });
                if let Some(so) = stdout {
                    for line in BufReader::new(so).lines().map_while(Result::ok) {
                        eprintln!("local_tts_setup: {line}");
                        if let Some(step) = line.trim().strip_prefix("step:") {
                            lock(&me.inner).setup_step = Some(step.trim().to_string());
                            me.emit_status();
                        }
                    }
                }
                let status = child.wait();
                if let Some(t) = err_thread {
                    let _ = t.join();
                }
                let tail: Vec<String> = lock(&err_tail)
                    .iter()
                    .rev()
                    .take(5)
                    .rev()
                    .cloned()
                    .collect();
                let result = match status {
                    Ok(s) if s.success() && setup_ready(&me.root) => Ok(()),
                    Ok(s) if s.success() => Err(
                        "Setup finished but did not complete (the setup marker is missing)"
                            .to_string(),
                    ),
                    Ok(s) => Err(if tail.is_empty() {
                        format!("Setup failed ({s})")
                    } else {
                        tail.join("\n")
                    }),
                    Err(e) => Err(format!("Setup could not be waited on: {e}")),
                };
                {
                    let mut g = lock(&me.inner);
                    g.setup_step = None;
                    match &result {
                        Ok(()) => {
                            g.setup = SetupState::Idle;
                            g.setup_error = None;
                        }
                        Err(e) => {
                            g.setup = SetupState::Failed;
                            g.setup_error = Some(e.clone());
                        }
                    }
                }
                if let Err(e) = &result {
                    me.notice("error", "setup_failed", e);
                }
                me.emit_status();
            })
            .map_err(|e| fail_early(self, format!("Could not start the setup thread: {e}")))?;
        self.emit_status();
        Ok(())
    }
}

// ---- process-wide instance used by the Tauri commands ---------------------------------------

static GLOBAL: Mutex<Option<Arc<Supervisor>>> = Mutex::new(None);

pub fn global(root: &Path, emit: &Emit) -> Arc<Supervisor> {
    lock(&GLOBAL)
        .get_or_insert_with(|| {
            Supervisor::new(root.to_path_buf(), emit.clone(), Config::production())
        })
        .clone()
}

// ---- headless instance (companion-server process, satellite host answers) ----------------------
//
// No AppHandle exists there, so events go nowhere; every notice is still logged as a structured
// `ev=local_tts_notice` line. One supervisor per root, created on first use, never at startup.

static HEADLESS: Mutex<Vec<(PathBuf, Arc<Supervisor>)>> = Mutex::new(Vec::new());

fn headless(root: &Path) -> Arc<Supervisor> {
    let mut all = lock(&HEADLESS);
    if let Some((_, s)) = all.iter().find(|(r, _)| r == root) {
        return s.clone();
    }
    let emit: Emit = Arc::new(|_, _| {});
    let cfg = Config {
        idle_timeout: HEADLESS_IDLE,
        ..Config::production()
    };
    let s = Supervisor::new(root.to_path_buf(), emit, cfg);
    all.push((root.to_path_buf(), s.clone()));
    s
}

/// Test hook: install a supervisor (fake helper) as the headless instance for `root`.
#[cfg(test)]
pub fn install_headless_for_test(root: &Path, sup: Arc<Supervisor>) {
    let mut all = lock(&HEADLESS);
    all.retain(|(r, _)| r != root);
    all.push((root.to_path_buf(), sup));
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn synthesize(root: &Path, text: &str) -> Result<SynthResult, SpeechError> {
    headless(root).synthesize(text)
}

#[cfg_attr(not(test), allow(dead_code))]
/// Pure read of the setting/setup/voice preconditions; never starts anything.
pub fn speech_status(root: &Path) -> SpeechStatus {
    match check_preconditions(root, false, cfg!(target_os = "macos")) {
        Ok(v) => SpeechStatus {
            available: true,
            reason: None,
            voice: Some(v),
        },
        Err((code, _)) => SpeechStatus {
            available: false,
            reason: Some(code.to_string()),
            voice: None,
        },
    }
}

#[cfg_attr(not(test), allow(dead_code))]
/// Starts the helper in the background and returns at once. Fails with the precondition code.
pub fn warm_headless(root: &Path) -> Result<(), SpeechError> {
    let s = headless(root);
    let voice = s
        .check_runnable()
        .map_err(|(code, msg)| s.speech_fail(code, msg))?;
    s.ensure_running(&voice)
        .map_err(|m| SpeechError::new("synth_failed", m))
}

pub fn release_headless() {
    let all: Vec<Arc<Supervisor>> = lock(&HEADLESS).iter().map(|(_, s)| s.clone()).collect();
    for s in all {
        s.kill_helper();
    }
}

/// `voice_local_remote(operation, input)` (satellite Mac and host GUI): same handler as the `local_speech` companion operation.
pub fn local_speech_remote(root: &Path, operation: &str, input: &Value) -> Result<Value, String> {
    let mut m = json!({ "operation": operation });
    for key in ["text", "reply", "seq", "id"] {
        if let Some(v) = input.get(key) {
            m[key] = v.clone();
        }
    }
    local_speech(root, &m)
}

fn speech_err_string(e: &SpeechError) -> String {
    e.wire()
}

/// The `local_speech` operation, shared by the companion channel and `voice_local_remote`.
/// Input `{operation: status|warm|synthesize|release|voices|select_voice|voice_preview, text?, id?}`. Errors are `local_voice:<code>: <message>`.
pub fn local_speech(root: &Path, input: &Value) -> Result<Value, String> {
    local_speech_with(&headless(root), input)
}

pub fn local_speech_with(sup: &Arc<Supervisor>, input: &Value) -> Result<Value, String> {
    use base64::Engine as _;
    let bad = |m: &str| SpeechError::new("bad_request", m).wire();
    let op = input["operation"]
        .as_str()
        .ok_or_else(|| bad("`operation` must be one of status, warm, synthesize, release, voices, select_voice, voice_preview"))?;
    match op {
        "status" => serde_json::to_value(sup.speech_status()).map_err(|e| bad(&e.to_string())),
        "voices" => {
            settings::load(&sup.root).map_err(|m| SpeechError::new("settings", m).wire())?;
            let status = sup.status();
            Ok(json!({ "voice": status.voice, "voices": status.voices,
                "enabled": status.enabled, "setup": status.setup }))
        }
        "select_voice" => {
            let id = input["id"].as_str().ok_or_else(|| bad("`id` must be a string"))?;
            let voice = sup.select_voice(id)
                .map_err(|m| sup.speech_fail("selection_failed", m).wire())?;
            Ok(json!(voice))
        }
        "voice_preview" => {
            if input["id"].as_str() != Some(DUBLIN) {
                return Err(bad("No local preview for this voice"));
            }
            let path = voices_dir(&sup.root).join(DUBLIN).join("preview.wav");
            let bytes = std::fs::read(&path).map_err(|e| sup.speech_fail(
                "preview_unavailable", format!("Dublin preview is unavailable: {e}")
            ).wire())?;
            if bytes.len() > MAX_WAV_BYTES {
                return Err(bad("Dublin preview exceeds the audio size limit"));
            }
            Ok(json!({ "audio": base64::engine::general_purpose::STANDARD.encode(bytes) }))
        }
        "warm" => {
            let voice = sup
                .check_runnable()
                .map_err(|(code, msg)| speech_err_string(&sup.speech_fail(code, msg)))?;
            let started = Instant::now();
            sup.ensure_running(&voice)
                .map_err(|m| SpeechError::new("synth_failed", m).wire())?;
            eprintln!(
                "ev=local_speech_warm voice={} start_ms={}",
                voice.id,
                started.elapsed().as_millis()
            );
            Ok(json!({}))
        }
        "release" => {
            sup.release();
            Ok(json!({}))
        }
        "synthesize" => {
            let text = input["text"]
                .as_str()
                .ok_or_else(|| bad("`text` must be a string"))?;
            let tag = SynthTag {
                reply: input["reply"].as_str().map(|r| r.chars().take(128).collect()),
                seq: input["seq"].as_u64().map(|n| n.min(u32::MAX as u64) as u32),
            };
            let r = sup
                .synthesize_tagged(text, &tag)
                .map_err(|e| speech_err_string(&e))?;
            if r.wav.len() > MAX_WAV_BYTES {
                let e = sup.speech_fail(
                    "audio_too_large",
                    format!(
                        "The audio is {} bytes; the limit is {MAX_WAV_BYTES}. Send shorter text.",
                        r.wav.len()
                    ),
                );
                return Err(e.wire());
            }
            let audio = base64::engine::general_purpose::STANDARD.encode(&r.wav);
            // `macDoneMs` is the Mac's clock (epoch ms) when the response body was ready; the phone logs its own clock beside it.
            let mac_done_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            eprintln!(
                "ev=local_speech_response reply={} seq={} wav_bytes={} b64_bytes={} queue_wait_ms={} gen_ms={} mac_done_ms={mac_done_ms}",
                tag.reply.as_deref().unwrap_or("-"),
                tag.seq.map(|s| s.to_string()).unwrap_or_else(|| "-".into()),
                r.wav.len(),
                audio.len(),
                r.queue_wait_ms,
                r.gen_ms
            );
            Ok(json!({
                "audio": audio,
                "mime": "audio/wav",
                "audioMs": r.audio_ms,
                "genMs": r.gen_ms,
                "queueWaitMs": r.queue_wait_ms,
                "macDoneMs": mac_done_ms,
            }))
        }
        other => Err(bad(&format!(
            "`operation` must be one of status, warm, synthesize, release, voices, select_voice, voice_preview (got {other:?})"
        ))),
    }
}

/// App-exit path: kill the helper if one exists. Never spawns anything.
pub fn shutdown_global() {
    release_headless();
    let s = lock(&GLOBAL).take();
    if let Some(s) = s {
        s.kill_helper();
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    type Events = Arc<Mutex<Vec<(String, Value)>>>;

    const FAKE: &str = r#"
mode=$1; log=$2
echo '{"ev":"loading"}'
case $mode in
  exit_early) echo "boom on stderr" >&2; exit 3;;
  never) while read l; do case "$l" in *shutdown*) exit 0;; esac; done; exit 0;;
  slowready) sleep 0.4;;
esac
echo '{"ev":"ready","load_ms":1,"warmup_ms":1}'
started=""
while read l; do
  echo "$l" >> "$log"
  u=$(printf %s "$l" | sed -n 's/.*"utterance":"\([^"]*\)".*/\1/p')
  s=$(printf %s "$l" | sed -n 's/.*"seq":\([0-9]*\).*/\1/p')
  case "$l" in
    *'"op":"speak"'*)
      if [ -z "$started" ]; then started=1; echo "{\"ev\":\"start\",\"utterance\":\"$u\"}"; fi
      if [ "$mode" = slow ]; then t=3000; else t=100; fi
      echo "{\"ev\":\"sentence\",\"utterance\":\"$u\",\"seq\":$s,\"ttfa_ms\":$t,\"gen_ms\":10,\"audio_ms\":500,\"rtf\":0.5,\"queued_ms\":0}"
      if [ "$mode" = played ]; then echo "{\"ev\":\"played\",\"utterance\":\"$u\",\"seq\":$s,\"play_start_ts\":1000.5,\"play_end_ts\":1500.5,\"gap_before_ms\":300.0,\"underrun\":false,\"underrun_ms\":0.0,\"trim_lead_ms\":15.0,\"trim_tail_ms\":40.0,\"text_to_audio_ms\":420.0,\"chars\":4,\"text\":\"Hi.\"}"; fi
      if [ "$mode" = behind ]; then echo "{\"ev\":\"behind\",\"utterance\":\"$u\",\"seq\":$s,\"rtf\":1.8,\"delay_ms\":1500.0}"; fi
      if [ "$mode" = error ]; then echo '{"ev":"error","code":"gen_failed","message":"oops","utterance":"u1","fatal":false}'; fi
      ;;
    *'"op":"synth"'*)
      id=$(printf %s "$l" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
      p=$(printf %s "$l" | sed -n 's/.*"path":"\([^"]*\)".*/\1/p')
      case $mode in
        synth_err) echo "{\"ev\":\"error\",\"code\":\"synth_failed\",\"message\":\"model blew up\",\"id\":\"$id\",\"fatal\":false}";;
        synth_exit) exit 4;;
        synth_hang) :;;
        *) if [ "$mode" = synth_slow ]; then sleep 0.4; fi
           printf 'RIFFfake-wav-bytes' > "$p"
           echo "{\"ev\":\"synth_done\",\"id\":\"$id\",\"path\":\"$p\",\"audio_ms\":1500.0,\"gen_ms\":200.0,\"rtf\":0.13}";;
      esac;;
    *'"op":"finish"'*) started=""; echo "{\"ev\":\"end\",\"utterance\":\"$u\",\"reason\":\"finished\"}";;
    *'"op":"stop"'*) started=""; echo '{"ev":"end","utterance":"u1","reason":"stopped"}';;
    *shutdown*) exit 0;;
  esac
done
"#;

    struct Fx {
        sup: Arc<Supervisor>,
        events: Events,
        root: PathBuf,
        log: PathBuf,
    }

    impl Fx {
        fn names(&self, ev: &str) -> Vec<Value> {
            lock(&self.events)
                .iter()
                .filter(|(e, _)| e == ev)
                .map(|(_, v)| v.clone())
                .collect()
        }
        fn notices(&self) -> Vec<String> {
            self.names("voice-local://notice")
                .iter()
                .map(|v| v["code"].as_str().unwrap().to_string())
                .collect()
        }
        fn log_lines(&self) -> Vec<String> {
            std::fs::read_to_string(&self.log)
                .unwrap_or_default()
                .lines()
                .map(String::from)
                .collect()
        }
    }

    fn wait_until(what: &str, f: impl Fn() -> bool) {
        let t = Instant::now();
        while !f() {
            assert!(
                t.elapsed() < Duration::from_secs(8),
                "timed out waiting for {what}"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn pid_alive(pid: u32) -> bool {
        unsafe { libc::kill(pid as i32, 0) == 0 }
    }

    fn fixture(
        name: &str,
        mode: &str,
        ready: bool,
        enabled: bool,
        voice: bool,
        tweak: impl FnOnce(&mut Config),
    ) -> Fx {
        let root = settings::test_root(&format!("localtts-{name}"));
        let script = root.join("fake.sh");
        std::fs::write(&script, FAKE).unwrap();
        let log = root.join("cmds.log");
        if ready {
            let venv = tts_dir(&root).join("venv");
            std::fs::create_dir_all(venv.join("bin")).unwrap();
            std::fs::write(venv.join("bin/python"), "").unwrap();
            std::fs::write(venv.join(SETUP_MARKER), "").unwrap();
        }
        if voice {
            let d = voices_dir(&root).join("mine");
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(d.join("reference.wav"), "RIFF").unwrap();
            std::fs::write(d.join("reference.txt"), "hello").unwrap();
            std::fs::write(
                d.join("voice.json"),
                r#"{"id":"mine","name":"Mine","attribution":"me"}"#,
            )
            .unwrap();
        }
        if enabled {
            settings::modify(&root, |s| {
                s.local_voice_enabled = true;
                Ok(())
            })
            .unwrap();
        }
        let events: Events = Arc::new(Mutex::new(vec![]));
        let ev = events.clone();
        let emit: Emit = Arc::new(move |e: &str, p: Value| lock(&ev).push((e.to_string(), p)));
        let mut cfg = Config {
            launch: Launch::Custom {
                setup: ("/bin/sh".into(), vec![]),
                server: (
                    "/bin/sh".into(),
                    vec![
                        script.to_string_lossy().to_string(),
                        mode.into(),
                        log.to_string_lossy().to_string(),
                    ],
                ),
            },
            load_timeout: Duration::from_secs(30),
            idle_timeout: Duration::from_secs(600),
            synth_base_timeout: Duration::from_secs(10),
            synth_per_char: Duration::from_millis(10),
        };
        tweak(&mut cfg);
        Fx {
            sup: Supervisor::new(root.clone(), emit, cfg),
            events,
            root,
            log,
        }
    }

    fn standard(name: &str, mode: &str) -> Fx {
        fixture(name, mode, true, true, true, |_| {})
    }

    /// For other modules' tests: a ready root whose headless supervisor runs the fake helper (`mode` as in FAKE).
    pub(crate) fn install_fake_headless(name: &str, mode: &str) -> PathBuf {
        let fx = standard(name, mode);
        install_headless_for_test(&fx.root, fx.sup.clone());
        fx.root.clone()
    }

    #[test]
    fn local_tts_status_transitions_stopped_loading_ready() {
        let fx = standard("trans", "slowready");
        assert_eq!(fx.sup.status().engine, "stopped");
        assert!(fx.sup.pid().is_none(), "nothing spawned before warm");
        fx.sup.warm().unwrap();
        assert_eq!(fx.sup.status().engine, "loading");
        wait_until("ready status event", || {
            fx.names("voice-local://status").len() >= 2
        });
        let seen: Vec<String> = fx
            .names("voice-local://status")
            .iter()
            .map(|v| v["engine"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(seen, vec!["loading", "ready"]);
        let st = fx.sup.status();
        assert_eq!(st.voice.as_ref().unwrap().id, "mine");
        assert_eq!(st.setup, "ready");
        let j = serde_json::to_value(&st).unwrap();
        assert!(j["engineError"].is_null() && j["voices"].is_array() && j["setupStep"].is_null());
        fx.sup.release();
    }

    #[test]
    fn local_tts_speak_before_ready_is_queued_and_delivered_in_order() {
        let fx = standard("queue", "slowready");
        fx.sup.speak("u1", 0, "First.").unwrap();
        fx.sup.speak("u1", 1, "Second.").unwrap();
        fx.sup.finish("u1").unwrap();
        assert_eq!(fx.sup.status().engine, "loading");
        assert!(fx.log_lines().is_empty());
        wait_until("end event", || !fx.names("voice-tts://end").is_empty());
        let lines = fx.log_lines();
        assert_eq!(lines.len(), 3, "{lines:?}");
        assert!(
            lines[0].contains("\"seq\":0")
                && lines[1].contains("\"seq\":1")
                && lines[2].contains("\"op\":\"finish\""),
            "{lines:?}"
        );
        assert_eq!(fx.names("voice-tts://start").len(), 1);
        assert_eq!(
            fx.names("voice-tts://end")[0],
            json!({ "utterance": "u1", "interrupted": false })
        );
        assert_eq!(fx.names("voice-local://sentence").len(), 2);
        assert_eq!(fx.names("voice-local://sentence")[1]["seq"], 1);
        assert!(fx.notices().is_empty(), "{:?}", fx.notices());
        fx.sup.release();
    }

    #[test]
    fn local_tts_stop_sends_stop_and_reports_interrupted() {
        let fx = standard("stop", "ok");
        fx.sup.speak("u1", 0, "Hi.").unwrap();
        wait_until("start", || !fx.names("voice-tts://start").is_empty());
        fx.sup.stop().unwrap();
        wait_until("end", || !fx.names("voice-tts://end").is_empty());
        assert_eq!(
            fx.names("voice-tts://end")[0],
            json!({ "utterance": "u1", "interrupted": true })
        );
        fx.sup.release();
    }

    #[test]
    fn local_tts_disable_kills_process() {
        let fx = standard("disable", "ok");
        fx.sup.warm().unwrap();
        let pid = fx.sup.pid().unwrap();
        wait_until("ready", || fx.sup.status().engine == "ready");
        assert!(pid_alive(pid));
        let st = fx.sup.set_enabled(false).unwrap();
        assert!(!st.enabled && st.engine == "stopped");
        assert!(!pid_alive(pid), "helper must be gone after disable");
        assert!(fx.sup.pid().is_none());
        assert!(!settings::load(&fx.root).unwrap().local_voice_enabled);
        // enabling does not start it
        fx.sup.set_enabled(true).unwrap();
        assert!(fx.sup.pid().is_none());
    }

    #[test]
    fn local_tts_release_kills_process() {
        let fx = standard("release", "never");
        fx.sup.warm().unwrap();
        let pid = fx.sup.pid().unwrap();
        fx.sup.release();
        assert!(!pid_alive(pid));
        assert_eq!(fx.sup.status().engine, "stopped");
        assert!(fx.notices().is_empty());
    }

    #[test]
    fn local_tts_unexpected_exit_notice_and_engine_error() {
        let fx = standard("exit", "exit_early");
        fx.sup.warm().unwrap();
        wait_until("helper_exited", || {
            fx.notices().contains(&"helper_exited".to_string())
        });
        let n = &fx.names("voice-local://notice")[0];
        assert_eq!(n["level"], "error");
        let msg = n["message"].as_str().unwrap();
        assert!(
            msg.contains("boom on stderr") && msg.contains("exit"),
            "{msg}"
        );
        let st = fx.sup.status();
        assert_eq!(st.engine, "error");
        assert!(st.engine_error.unwrap().contains("boom on stderr"));
        assert!(fx.sup.pid().is_none(), "no auto restart");
    }

    #[test]
    fn local_tts_helper_error_event_becomes_notice() {
        let fx = standard("err", "error");
        fx.sup.speak("u1", 0, "Hi.").unwrap();
        wait_until("notice", || {
            fx.notices().contains(&"gen_failed".to_string())
        });
        let n = fx.names("voice-local://notice");
        assert_eq!(
            (n[0]["level"].as_str(), n[0]["message"].as_str()),
            (Some("error"), Some("oops"))
        );
        fx.sup.release();
    }

    #[test]
    fn local_tts_slow_sentence_emits_slow_start() {
        let fx = standard("slow", "slow");
        fx.sup.speak("u1", 0, "Hi.").unwrap();
        wait_until("slow_start", || {
            fx.notices().contains(&"slow_start".to_string())
        });
        let n = &fx.names("voice-local://notice")[0];
        assert_eq!(n["level"], "warn");
        assert_eq!(n["message"], "Local voice is slow: 3.0 s before speaking");
        fx.sup.release();
    }

    #[test]
    fn local_tts_speak_forwards_join_and_text_ts_and_defaults_stay_absent() {
        let fx = standard("join", "ok");
        fx.sup
            .speak_with("u1", 1, "Second.", Some("paragraph"), Some(1234.5))
            .unwrap();
        fx.sup.speak("u1", 2, "Third.").unwrap();
        wait_until("both commands", || fx.log_lines().len() == 2);
        let lines = fx.log_lines();
        let a: Value = serde_json::from_str(&lines[0]).unwrap();
        assert_eq!(
            (a["join"].as_str(), a["text_ts"].as_f64()),
            (Some("paragraph"), Some(1234.5)),
            "{lines:?}"
        );
        let b: Value = serde_json::from_str(&lines[1]).unwrap();
        assert!(
            b.get("join").is_none() && b.get("text_ts").is_none(),
            "{lines:?}"
        );
        fx.sup.release();
    }

    #[test]
    fn local_tts_speak_rejects_invalid_join_naming_the_field() {
        let fx = standard("badjoin", "ok");
        let e = fx
            .sup
            .speak_with("u1", 1, "Hi.", Some("bogus"), None)
            .unwrap_err();
        assert!(
            e.contains("`join`") && e.contains("clause, sentence, paragraph, item"),
            "{e}"
        );
        let e = fx
            .sup
            .speak_with("u1", 1, "Hi.", None, Some(f64::NAN))
            .unwrap_err();
        assert!(e.contains("`textTs`"), "{e}");
        for j in JOINS {
            fx.sup.speak_with("u1", 1, "Hi.", Some(j), None).unwrap();
        }
        wait_until("valid joins delivered", || fx.log_lines().len() == 4);
        assert!(fx.log_lines().iter().all(|l| !l.contains("bogus")));
        fx.sup.release();
    }

    #[test]
    fn local_tts_played_event_is_forwarded_camel_case_and_has_a_log_line() {
        let fx = standard("played", "played");
        fx.sup.speak("u1", 0, "Hi.").unwrap();
        wait_until("played event", || {
            !fx.names("voice-local://played").is_empty()
        });
        let p = &fx.names("voice-local://played")[0];
        assert_eq!(
            *p,
            json!({
                "utterance": "u1", "seq": 0, "playStartTs": 1000.5, "playEndTs": 1500.5, "gapBeforeMs": 300.0, "underrun": false, "underrunMs": 0.0,
                "trimLeadMs": 15.0, "trimTailMs": 40.0, "textToAudioMs": 420.0, "join": null, "chars": 4, "queuedMs": null, "ttfaMs": null,
                "genMs": null, "audioMs": null, "rtf": null
            })
        );
        let line = chunk_log_line(
            "played",
            &json!({ "utterance": "u1", "seq": 0, "gap_before_ms": 300.0, "underrun_ms": 0.0, "text_to_audio_ms": 420.0, "text": "x".repeat(200) }),
        );
        assert!(
            line.starts_with("ev=local_tts_chunk phase=played utterance=\"u1\" seq=0"),
            "{line}"
        );
        assert!(
            line.contains("gap_before_ms=300.0")
                && line.contains("underrun_ms=0.0")
                && line.contains("text_to_audio_ms=420.0"),
            "{line}"
        );
        assert!(
            line.ends_with(&format!("text=\"{}\"", "x".repeat(80))),
            "{line}"
        );
        let sl = chunk_log_line(
            "sentence",
            &json!({ "utterance": "u1", "seq": 1, "queued_ms": 5.0, "ttfa_ms": 250.0, "gen_ms": 900.0, "audio_ms": 2400.0, "rtf": 0.375 }),
        );
        assert!(
            sl.contains("phase=sentence")
                && sl.contains("queued_ms=5.0")
                && sl.contains("ttfa_ms=250.0")
                && sl.contains("gen_ms=900.0")
                && sl.contains("audio_ms=2400.0")
                && sl.contains("rtf=0.375"),
            "{sl}"
        );
        assert!(fx.notices().is_empty(), "{:?}", fx.notices());
        fx.sup.release();
    }

    #[test]
    fn local_tts_behind_gives_one_warn_notice_per_utterance() {
        let fx = standard("behind", "behind");
        fx.sup.speak("u1", 0, "One.").unwrap();
        fx.sup.speak("u1", 1, "Two.").unwrap();
        fx.sup.speak("u2", 0, "Three.").unwrap();
        wait_until("two notices", || fx.notices().len() == 2);
        std::thread::sleep(Duration::from_millis(200));
        let n = fx.names("voice-local://notice");
        assert_eq!(n.len(), 2, "{n:?}");
        assert!(
            n.iter().all(|x| x["code"] == "behind"
                && x["level"] == "warn"
                && x["message"] == "Local voice is running behind: paused 1.5 s"),
            "{n:?}"
        );
        fx.sup.release();
    }

    #[test]
    fn local_tts_load_timeout_kills_and_notifies() {
        let fx = fixture("timeout", "never", true, true, true, |c| {
            c.load_timeout = Duration::from_millis(300)
        });
        fx.sup.warm().unwrap();
        let pid = fx.sup.pid().unwrap();
        wait_until("load_timeout", || {
            fx.notices().contains(&"load_timeout".to_string())
        });
        assert!(!pid_alive(pid));
        let st = fx.sup.status();
        assert_eq!(st.engine, "error");
        assert!(st.engine_error.is_some());
    }

    #[test]
    fn local_tts_idle_ready_helper_is_released_with_warning() {
        let fx = fixture("idle", "ok", true, true, true, |c| {
            c.idle_timeout = Duration::from_millis(400)
        });
        fx.sup.warm().unwrap();
        let pid = fx.sup.pid().unwrap();
        wait_until("idle_released", || {
            fx.notices().contains(&"idle_released".to_string())
        });
        assert!(!pid_alive(pid));
        assert_eq!(fx.names("voice-local://notice")[0]["level"], "warn");
        assert_eq!(fx.sup.status().engine, "stopped");
    }

    #[test]
    fn local_tts_preconditions_fail_loudly_without_spawning() {
        // disabled
        let fx = fixture("pre-off", "ok", true, false, true, |_| {});
        assert!(fx
            .sup
            .speak("u", 0, "x")
            .unwrap_err()
            .contains("turned off"));
        assert!(fx.sup.warm().is_err());
        assert_eq!(fx.notices(), vec!["disabled", "disabled"]);
        assert!(fx.sup.pid().is_none());
        // setup missing
        let fx = fixture("pre-setup", "ok", false, true, true, |_| {});
        assert!(fx
            .sup
            .speak("u", 0, "x")
            .unwrap_err()
            .contains("not set up"));
        assert_eq!(fx.notices(), vec!["not_set_up"]);
        assert!(fx.sup.pid().is_none());
        // no voice
        let fx = fixture("pre-voice", "ok", true, true, false, |_| {});
        assert!(fx.sup.warm().unwrap_err().contains("No local voice"));
        assert_eq!(fx.notices(), vec!["no_voice"]);
        assert!(fx.sup.pid().is_none());
        assert_eq!(fx.names("voice-local://notice")[0]["level"], "error");
    }

    #[test]
    fn local_tts_import_voice_writes_files_and_validates() {
        let fx = fixture("import", "ok", true, true, false, |_| {});
        let wav = fx.root.join("in.wav");
        std::fs::write(&wav, "RIFFdata").unwrap();
        let w = wav.to_string_lossy().to_string();
        assert!(fx
            .sup
            .import_voice(&w, "   ", "Anna", "x")
            .unwrap_err()
            .contains("transcript"));
        assert!(fx
            .sup
            .import_voice("/nonexistent/x.wav", "hi", "Anna", "x")
            .unwrap_err()
            .contains("not found"));
        assert!(list_voices(&fx.root).is_empty());
        let v = fx
            .sup
            .import_voice(&w, "Hello there.", "Anna B.", "CC0 by Anna")
            .unwrap();
        assert_eq!(
            (v.id.as_str(), v.name.as_str(), v.attribution.as_str()),
            ("anna-b", "Anna B.", "CC0 by Anna")
        );
        let d = voices_dir(&fx.root).join("anna-b");
        assert_eq!(std::fs::read(d.join("reference.wav")).unwrap(), b"RIFFdata");
        assert_eq!(
            std::fs::read_to_string(d.join("reference.txt")).unwrap(),
            "Hello there."
        );
        let j: Value =
            serde_json::from_slice(&std::fs::read(d.join("voice.json")).unwrap()).unwrap();
        assert_eq!(j["id"], "anna-b");
        assert_eq!(fx.sup.status().voice.unwrap().id, "anna-b");
        let v2 = fx.sup.import_voice(&w, "Again.", "Anna B.", "").unwrap();
        assert_eq!(v2.id, "anna-b-2");
        assert_eq!(
            settings::load(&fx.root).unwrap().local_voice_id.as_deref(),
            Some("anna-b-2")
        );
        assert!(fx.sup.select_voice("nope").is_err());
        assert_eq!(fx.sup.select_voice("anna-b").unwrap().id, "anna-b");
    }

    #[test]
    fn local_tts_presets_preserve_an_implicit_import_and_reject_a_missing_explicit_voice() {
        let fx = standard("preset-default", "ok");
        let voices = voice_options(&fx.root, true);
        assert_eq!(voices.len(), 5);
        assert_eq!(selected_voice(None, &voices).unwrap().id, "mine");
        assert!(selected_voice(Some("missing"), &voices).is_none());
        assert_eq!(
            selected_voice(Some("preset-rowan"), &voices).unwrap().name,
            "Rowan"
        );
    }

    #[test]
    fn local_tts_mac_bridge_preserves_the_voice_id() {
        let fx = standard("preview-bridge", "ok");
        install_headless_for_test(&fx.root, fx.sup.clone());
        let dir = voices_dir(&fx.root).join(DUBLIN);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("preview.wav"), b"RIFFpreview").unwrap();
        let preview =
            local_speech_remote(&fx.root, "voice_preview", &json!({"id":DUBLIN})).unwrap();
        assert_eq!(preview["audio"], "UklGRnByZXZpZXc=");
        let selected =
            local_speech_remote(&fx.root, "select_voice", &json!({"id":"mine"})).unwrap();
        assert_eq!(selected["id"], "mine");
    }

    #[test]
    fn local_tts_remote_selection_persists_and_replaces_an_idle_warm_helper() {
        let fx = standard("remote-select", "ok");
        let other = Supervisor::new(fx.root.clone(), Arc::new(|_, _| {}), fx.sup.cfg.clone());
        fx.sup.warm().unwrap();
        let old_pid = fx.sup.pid().unwrap();
        let wav = voices_dir(&fx.root).join("mine/reference.wav");

        crate::call_presence::phone_beat(&fx.root, "device", "test-call").unwrap();
        let error = local_speech_with(&other, &json!({"operation":"select_voice","id":"mine"}))
            .unwrap_err();
        assert!(error.contains("End the active call"));
        assert_eq!(fx.sup.pid(), Some(old_pid));
        crate::call_presence::phone_end(&fx.root, "device").unwrap();

        other
            .import_voice(wav.to_str().unwrap(), "Hello.", "Other", "")
            .unwrap();
        let reply =
            local_speech_with(&other, &json!({"operation":"select_voice","id":"other"})).unwrap();
        assert_eq!(reply["id"], "other");
        let fresh = Supervisor::new(fx.root.clone(), Arc::new(|_, _| {}), fx.sup.cfg.clone());
        assert_eq!(fresh.status().voice.unwrap().id, "other");
        fx.sup.synthesize("Hello.").unwrap();
        assert_ne!(fx.sup.pid(), Some(old_pid));
        assert!(!pid_alive(old_pid));
        assert_eq!(lock(&fx.sup.inner).proc.as_ref().unwrap().voice_id, "other");
        fx.sup.release();
    }

    #[test]
    fn local_tts_select_other_voice_kills_running_helper() {
        let fx = standard("select", "ok");
        let wav = fx.root.join("in.wav");
        std::fs::write(&wav, "RIFF").unwrap();
        fx.sup.warm().unwrap();
        let pid = fx.sup.pid().unwrap();
        fx.sup
            .import_voice(&wav.to_string_lossy(), "t", "Other", "")
            .unwrap();
        assert!(!pid_alive(pid));
        assert!(fx.sup.pid().is_none());
    }

    #[test]
    fn local_tts_setup_tracks_steps_and_failure() {
        let fx = standard("setup", "ok");
        let ok = fx.root.join("setup_ok.sh");
        let marker = tts_dir(&fx.root).join("venv").join(SETUP_MARKER);
        std::fs::write(
            &ok,
            format!(
                "echo 'step: one'; echo 'step: two'; echo ok\ntouch '{}'\n",
                marker.display()
            ),
        )
        .unwrap();
        let bad = fx.root.join("setup_bad.sh");
        std::fs::write(&bad, "echo 'step: pip'; echo 'no network' >&2; exit 1\n").unwrap();
        let mk = |script: &Path| {
            let mut c = fx.sup.cfg.clone();
            c.launch = Launch::Custom {
                setup: ("/bin/sh".into(), vec![script.to_string_lossy().to_string()]),
                server: ("/bin/true".into(), vec![]),
            };
            Supervisor::new(fx.root.clone(), fx.sup.emit.clone(), c)
        };
        // failure: marker removed first
        std::fs::remove_file(&marker).unwrap();
        let s = mk(&bad);
        s.setup().unwrap();
        wait_until("failed", || s.status().setup == "failed");
        assert!(s.status().setup_error.unwrap().contains("no network"));
        // success on the same supervisor (retry allowed after failure)
        let s2 = mk(&ok);
        s2.setup().unwrap();
        assert!(s2.setup().is_err(), "second concurrent run refused");
        wait_until("ready", || s2.status().setup == "ready");
        assert!(fx
            .names("voice-local://status")
            .iter()
            .any(|v| v["setup"] == "installing"));
    }

    // ---- headless synthesis -----------------------------------------------------------------

    fn tmp_files(root: &Path) -> Vec<String> {
        std::fs::read_dir(tts_dir(root).join("tmp"))
            .map(|rd| {
                rd.flatten()
                    .map(|e| e.file_name().to_string_lossy().to_string())
                    .collect()
            })
            .unwrap_or_default()
    }

    #[test]
    fn local_tts_synthesize_returns_wav_and_deletes_temp_file() {
        let fx = standard("synth-ok", "ok");
        let r = fx.sup.synthesize("  Hello there.  ").unwrap();
        assert_eq!(r.wav, b"RIFFfake-wav-bytes");
        assert_eq!((r.audio_ms, r.gen_ms), (1500.0, 200.0));
        assert!(tmp_files(&fx.root).is_empty(), "{:?}", tmp_files(&fx.root));
        let line = fx
            .log_lines()
            .into_iter()
            .find(|l| l.contains("\"op\":\"synth\""))
            .unwrap();
        let v: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(v["text"], "Hello there.", "text is trimmed");
        assert!(
            v["path"].as_str().unwrap().contains("/voice/tts/tmp/"),
            "{line}"
        );
        assert!(fx.notices().is_empty(), "{:?}", fx.notices());
        fx.sup.release();
    }

    #[test]
    fn local_tts_synthesize_cleans_stale_temp_files_on_start() {
        let fx = standard("synth-clean", "ok");
        let tmp = tts_dir(&fx.root).join("tmp");
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(tmp.join("old.wav"), "x").unwrap();
        fx.sup.synthesize("Hi.").unwrap();
        assert!(tmp_files(&fx.root).is_empty());
        fx.sup.release();
    }

    #[test]
    fn local_tts_synthesize_precondition_codes() {
        for (name, ready, enabled, voice, code) in [
            ("s-off", true, false, true, "disabled"),
            ("s-setup", false, true, true, "not_set_up"),
            ("s-voice", true, true, false, "no_voice"),
        ] {
            let fx = fixture(name, "ok", ready, enabled, voice, |_| {});
            let e = fx.sup.synthesize("Hi.").unwrap_err();
            assert_eq!(e.code, code);
            assert!(
                e.wire().starts_with(&format!("local_voice:{code}: ")),
                "{}",
                e.wire()
            );
            assert!(fx.sup.pid().is_none(), "nothing spawned");
            assert_eq!(fx.notices(), vec![code.to_string()]);
            let st = fx.sup.speech_status();
            assert_eq!(
                (st.available, st.reason.as_deref(), st.voice.is_none()),
                (false, Some(code), true)
            );
            assert_eq!(speech_status(&fx.root).reason.as_deref(), Some(code));
        }
        let fx = standard("s-avail", "ok");
        let st = speech_status(&fx.root);
        assert!(st.available && st.reason.is_none());
        assert_eq!(st.voice.unwrap().id, "mine");
        assert!(fx.sup.pid().is_none(), "status never starts the helper");
    }

    #[test]
    fn local_tts_synthesize_validates_text() {
        let fx = standard("synth-text", "ok");
        assert_eq!(fx.sup.synthesize("   \n ").unwrap_err().code, "empty_text");
        assert_eq!(
            fx.sup.synthesize(&"a".repeat(1201)).unwrap_err().code,
            "text_too_long"
        );
        assert!(
            fx.sup.pid().is_none(),
            "invalid text never starts the helper"
        );
        assert!(fx.sup.synthesize(&"a".repeat(1200)).is_ok());
        fx.sup.release();
    }

    #[test]
    fn local_tts_synthesize_helper_error_is_synth_failed() {
        let fx = standard("synth-err", "synth_err");
        let e = fx.sup.synthesize("Hi.").unwrap_err();
        assert_eq!(
            (e.code.as_str(), e.message.as_str()),
            ("synth_failed", "model blew up")
        );
        assert!(tmp_files(&fx.root).is_empty());
        assert!(
            fx.sup.pid().is_some(),
            "a failed request does not kill the helper"
        );
        assert!(fx.notices().contains(&"synth_failed".to_string()));
        fx.sup.release();
    }

    #[test]
    fn local_tts_synthesize_helper_exit_mid_synth_is_helper_exited() {
        let fx = standard("synth-exit", "synth_exit");
        let e = fx.sup.synthesize("Hi.").unwrap_err();
        assert_eq!(e.code, "helper_exited", "{e:?}");
        assert!(fx.sup.pid().is_none());
        assert!(fx.notices().contains(&"helper_exited".to_string()));
    }

    #[test]
    fn local_tts_synthesize_timeout_kills_helper() {
        let fx = fixture("synth-timeout", "synth_hang", true, true, true, |c| {
            c.synth_base_timeout = Duration::from_millis(300);
            c.synth_per_char = Duration::ZERO;
        });
        let started = Instant::now();
        let e = fx.sup.synthesize("Hi.").unwrap_err();
        assert_eq!(e.code, "synth_timeout", "{e:?}");
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(fx.sup.pid().is_none(), "helper killed on timeout");
        assert!(fx.notices().contains(&"synth_timeout".to_string()));
    }

    #[test]
    fn local_tts_synthesize_timeout_pid_is_gone() {
        let fx = fixture("synth-timeout2", "synth_hang", true, true, true, |c| {
            c.synth_base_timeout = Duration::from_millis(300);
            c.synth_per_char = Duration::ZERO;
        });
        let fx_sup = fx.sup.clone();
        let (tx, rx) = std::sync::mpsc::channel();
        let h = std::thread::spawn(move || {
            let r = fx_sup.synthesize("Hi.");
            tx.send(()).ok();
            r
        });
        wait_until("helper spawned", || fx.sup.pid().is_some());
        let pid = fx.sup.pid().unwrap();
        rx.recv_timeout(Duration::from_secs(8)).unwrap();
        assert_eq!(h.join().unwrap().unwrap_err().code, "synth_timeout");
        assert!(!pid_alive(pid), "pid {pid} must be gone");
    }

    #[test]
    fn local_tts_concurrent_synthesize_calls_are_serialised() {
        let fx = standard("synth-conc", "synth_slow");
        let a = fx.sup.clone();
        let b = fx.sup.clone();
        let ha = std::thread::spawn(move || a.synthesize("First."));
        let hb = std::thread::spawn(move || b.synthesize("Second."));
        let mut max_inflight = 0;
        while !(ha.is_finished() && hb.is_finished()) {
            max_inflight = max_inflight.max(lock(&fx.sup.inner).synth_waiters.len());
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(ha.join().unwrap().is_ok() && hb.join().unwrap().is_ok());
        assert_eq!(max_inflight, 1, "never more than one request in the helper");
        assert_eq!(
            fx.log_lines()
                .iter()
                .filter(|l| l.contains("\"op\":\"synth\""))
                .count(),
            2
        );
        assert!(tmp_files(&fx.root).is_empty());
        fx.sup.release();
    }

    #[test]
    fn local_tts_synth_gate_serves_lowest_seq_of_newest_reply_first() {
        let gate = Arc::new(SynthGate::default());
        let order = Arc::new(Mutex::new(Vec::<String>::new()));
        let (held, _) = gate.acquire(&SynthTag::default());
        let tag = |r: &str, s: u32| SynthTag {
            reply: Some(r.into()),
            seq: Some(s),
        };
        let mut hs = vec![];
        // Arrival order: old reply seq 0, new reply seq 2, new seq 1, new seq 0.
        for (r, s) in [("old", 0u32), ("new", 2), ("new", 1), ("new", 0)] {
            let (g, o) = (gate.clone(), order.clone());
            let t = tag(r, s);
            hs.push(std::thread::spawn(move || {
                let (_p, _) = g.acquire(&t);
                lock(&o).push(format!("{r}{s}"));
                std::thread::sleep(Duration::from_millis(20));
            }));
            // Make arrival order deterministic.
            wait_until("waiter queued", || {
                lock(&gate.state).waiting.len() == hs.len()
            });
        }
        drop(held);
        for h in hs {
            h.join().unwrap();
        }
        assert_eq!(*lock(&order), vec!["new0", "new1", "new2", "old0"]);
    }

    #[test]
    fn local_tts_synth_gate_untagged_callers_stay_first_come_first_served() {
        let gate = Arc::new(SynthGate::default());
        let order = Arc::new(Mutex::new(Vec::<usize>::new()));
        let (held, _) = gate.acquire(&SynthTag::default());
        let mut hs = vec![];
        for i in 0..3usize {
            let (g, o) = (gate.clone(), order.clone());
            hs.push(std::thread::spawn(move || {
                let (_p, _) = g.acquire(&SynthTag::default());
                lock(&o).push(i);
            }));
            wait_until("waiter queued", || {
                lock(&gate.state).waiting.len() == hs.len()
            });
        }
        drop(held);
        for h in hs {
            h.join().unwrap();
        }
        assert_eq!(*lock(&order), vec![0, 1, 2]);
    }

    #[test]
    fn local_tts_release_kills_synthesis_helper() {
        let fx = standard("synth-release", "ok");
        fx.sup.synthesize("Hi.").unwrap();
        let pid = fx.sup.pid().unwrap();
        fx.sup.release();
        assert!(!pid_alive(pid));
        // and it restarts on the next request
        assert!(fx.sup.synthesize("Again.").is_ok());
        fx.sup.release();
    }

    #[test]
    fn local_tts_idle_release_skipped_while_synthesising() {
        let fx = fixture("synth-idle", "synth_hang", true, true, true, |c| {
            c.idle_timeout = Duration::from_millis(200);
            c.synth_base_timeout = Duration::from_secs(1);
            c.synth_per_char = Duration::ZERO;
        });
        let e = fx.sup.synthesize("Hi.").unwrap_err();
        assert_eq!(e.code, "synth_timeout");
        assert!(
            !fx.notices().contains(&"idle_released".to_string()),
            "{:?}",
            fx.notices()
        );
    }

    #[test]
    fn local_speech_operations_and_error_format() {
        let fx = standard("speech-op", "ok");
        // status never starts the helper
        let st = local_speech_with(&fx.sup, &json!({"operation":"status"})).unwrap();
        assert_eq!(
            st,
            json!({"available":true,"reason":null,"voice":{"id":"mine","name":"Mine","attribution":"me"}})
        );
        assert!(fx.sup.pid().is_none());
        // warm returns {} immediately and starts the helper
        assert_eq!(
            local_speech_with(&fx.sup, &json!({"operation":"warm"})).unwrap(),
            json!({})
        );
        assert!(fx.sup.pid().is_some());
        // synthesize
        let out =
            local_speech_with(&fx.sup, &json!({"operation":"synthesize","text":"Hello."})).unwrap();
        use base64::Engine as _;
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(out["audio"].as_str().unwrap())
                .unwrap(),
            b"RIFFfake-wav-bytes"
        );
        assert_eq!(
            (
                out["mime"].as_str(),
                out["audioMs"].as_f64(),
                out["genMs"].as_f64()
            ),
            (Some("audio/wav"), Some(1500.0), Some(200.0))
        );
        // release
        let pid = fx.sup.pid().unwrap();
        assert_eq!(
            local_speech_with(&fx.sup, &json!({"operation":"release"})).unwrap(),
            json!({})
        );
        assert!(!pid_alive(pid));
        // validation errors name the field
        let e = local_speech_with(&fx.sup, &json!({})).unwrap_err();
        assert!(
            e.starts_with("local_voice:bad_request: ") && e.contains("`operation`"),
            "{e}"
        );
        let e = local_speech_with(&fx.sup, &json!({"operation":"nope"})).unwrap_err();
        assert!(
            e.starts_with("local_voice:bad_request: ") && e.contains("`operation`"),
            "{e}"
        );
        let e = local_speech_with(&fx.sup, &json!({"operation":"synthesize"})).unwrap_err();
        assert!(
            e.starts_with("local_voice:bad_request: ") && e.contains("`text`"),
            "{e}"
        );
        // coded errors
        let e =
            local_speech_with(&fx.sup, &json!({"operation":"synthesize","text":"  "})).unwrap_err();
        assert!(e.starts_with("local_voice:empty_text: "), "{e}");
        let e = local_speech_with(
            &fx.sup,
            &json!({"operation":"synthesize","text":"a".repeat(1201)}),
        )
        .unwrap_err();
        assert!(e.starts_with("local_voice:text_too_long: "), "{e}");
    }

    #[test]
    fn local_speech_precondition_errors_use_the_wire_format() {
        let fx = fixture("speech-off", "ok", true, false, true, |_| {});
        for op in ["warm", "synthesize"] {
            let e = local_speech_with(&fx.sup, &json!({"operation":op,"text":"Hi."})).unwrap_err();
            assert!(
                e.starts_with("local_voice:disabled: ") && e.contains("turned off"),
                "{e}"
            );
        }
        assert_eq!(
            local_speech_with(&fx.sup, &json!({"operation":"status"})).unwrap()["reason"],
            "disabled"
        );
        let fx = standard("speech-err", "synth_err");
        assert_eq!(
            local_speech_with(&fx.sup, &json!({"operation":"synthesize","text":"Hi."}))
                .unwrap_err(),
            "local_voice:synth_failed: model blew up"
        );
        fx.sup.release();
    }

    #[test]
    fn local_speech_refuses_audio_over_the_size_cap() {
        let fx = standard("speech-big", "ok");
        // Replace the helper with one that writes a >4 MiB file.
        let big = fx.root.join("big.sh");
        std::fs::write(
            &big,
            r#"echo '{"ev":"ready"}'
while read l; do
  case "$l" in
    *'"op":"synth"'*)
      id=$(printf %s "$l" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
      p=$(printf %s "$l" | sed -n 's/.*"path":"\([^"]*\)".*/\1/p')
      head -c 4300000 /dev/zero > "$p"
      echo "{\"ev\":\"synth_done\",\"id\":\"$id\",\"audio_ms\":1.0,\"gen_ms\":1.0}";;
    *shutdown*) exit 0;;
  esac
done
"#,
        )
        .unwrap();
        let mut cfg = fx.sup.cfg.clone();
        cfg.launch = Launch::Custom {
            setup: ("/bin/sh".into(), vec![]),
            server: ("/bin/sh".into(), vec![big.to_string_lossy().to_string()]),
        };
        let sup = Supervisor::new(fx.root.clone(), fx.sup.emit.clone(), cfg);
        let e =
            local_speech_with(&sup, &json!({"operation":"synthesize","text":"Hi."})).unwrap_err();
        assert!(e.starts_with("local_voice:audio_too_large: "), "{e}");
        sup.release();
    }

    #[test]
    fn local_speech_goes_through_the_headless_instance_by_root() {
        let fx = standard("speech-headless", "ok");
        install_headless_for_test(&fx.root, fx.sup.clone());
        assert_eq!(
            local_speech(&fx.root, &json!({"operation":"status"})).unwrap()["available"],
            true
        );
        assert!(
            local_speech(&fx.root, &json!({"operation":"synthesize","text":"Hi."})).unwrap()
                ["audio"]
                .is_string()
        );
        warm_headless(&fx.root).unwrap();
        release_headless();
        assert!(fx.sup.pid().is_none());
        let off = fixture("speech-headless-off", "ok", true, false, true, |_| {});
        assert_eq!(warm_headless(&off.root).unwrap_err().code, "disabled");
        assert_eq!(synthesize(&off.root, "Hi.").unwrap_err().code, "disabled");
    }

    /// Real engine, real voice: `cargo test -p freddai-native --lib local_tts_real_synth -- --ignored --nocapture`.
    /// Points a temp root at the installed venv and the Dublin voice via symlinks.
    #[test]
    #[ignore]
    fn local_tts_real_synth_for_a_satellite() {
        let app = PathBuf::from(std::env::var("HOME").unwrap())
            .join("Library/Application Support/com.freddai.desktop/voice/tts");
        let voice_id = "irish-dublin-03";
        assert!(
            app.join("venv/bin/python").is_file()
                && app
                    .join("voices")
                    .join(voice_id)
                    .join("reference.wav")
                    .is_file(),
            "real venv/voice missing under {}",
            app.display()
        );
        let root = settings::test_root("localtts-real");
        let tts = tts_dir(&root);
        std::fs::create_dir_all(&tts).unwrap();
        std::os::unix::fs::symlink(app.join("venv"), tts.join("venv")).unwrap();
        std::os::unix::fs::symlink(app.join("voices"), tts.join("voices")).unwrap();
        assert!(setup_ready(&root), "real venv has no setup marker");
        settings::modify(&root, |s| {
            s.local_voice_enabled = true;
            s.local_voice_id = Some(voice_id.into());
            Ok(())
        })
        .unwrap();
        let emit: Emit = Arc::new(|_, _| {});
        let sup = Supervisor::new(
            root.clone(),
            emit,
            Config {
                idle_timeout: HEADLESS_IDLE,
                ..Config::production()
            },
        );
        let started = Instant::now();
        let r = sup
            .synthesize(
                "Hello Denis, this is the Dublin voice, synthesised on the host for a satellite.",
            )
            .expect("real synthesis");
        let total = started.elapsed();
        // RIFF/WAVE, 24 kHz mono 16-bit
        assert_eq!(&r.wav[0..4], b"RIFF");
        assert_eq!(&r.wav[8..12], b"WAVE");
        let ch = u16::from_le_bytes([r.wav[22], r.wav[23]]);
        let sr = u32::from_le_bytes([r.wav[24], r.wav[25], r.wav[26], r.wav[27]]);
        let bits = u16::from_le_bytes([r.wav[34], r.wav[35]]);
        assert_eq!((ch, sr, bits), (1, 24000, 16));
        let data_at = r
            .wav
            .windows(4)
            .position(|w| w == b"data")
            .expect("data chunk")
            + 8;
        let pcm: Vec<i16> = r.wav[data_at..]
            .chunks_exact(2)
            .map(|b| i16::from_le_bytes([b[0], b[1]]))
            .collect();
        let secs = pcm.len() as f64 / 24000.0;
        let rms = (pcm
            .iter()
            .map(|&x| (x as f64 / 32768.0).powi(2))
            .sum::<f64>()
            / pcm.len() as f64)
            .sqrt();
        assert!((2.0..=10.0).contains(&secs), "duration {secs}");
        assert!(rms > 0.01, "silent? rms={rms}");
        let out = Path::new(
            "/Users/denisduvauchelle/Documents/voice-library/bench/satellite-proof/host-synth.wav",
        );
        std::fs::create_dir_all(out.parent().unwrap()).unwrap();
        std::fs::write(out, &r.wav).unwrap();
        println!("REAL SYNTH: audio_ms={:.1} gen_ms={:.1} cold_total_ms={} wav_bytes={} duration_s={secs:.2} rms={rms:.4} -> {}", r.audio_ms, r.gen_ms, total.as_millis(), r.wav.len(), out.display());
        let t2 = Instant::now();
        let r2 = sup
            .synthesize("A second sentence, once the model is warm.")
            .expect("warm synthesis");
        println!(
            "WARM SYNTH: audio_ms={:.1} gen_ms={:.1} total_ms={}",
            r2.audio_ms,
            r2.gen_ms,
            t2.elapsed().as_millis()
        );
        sup.release();
    }

    #[test]
    fn local_tts_settings_round_trip_and_old_files_load() {
        let root = settings::test_root("localtts-settings");
        let s = settings::modify(&root, |s| {
            s.local_voice_enabled = true;
            s.local_voice_id = Some("mine".into());
            Ok(())
        })
        .unwrap();
        assert_eq!(settings::load(&root).unwrap(), s);
        let raw =
            std::fs::read_to_string(settings::voice_dir(&root).join("settings.json")).unwrap();
        assert!(raw.contains("localVoiceEnabled") && raw.contains("localVoiceId"));
        std::fs::write(
            settings::voice_dir(&root).join("settings.json"),
            r#"{"enabled":true,"shortcut":"MetaRight"}"#,
        )
        .unwrap();
        let old = settings::load(&root).unwrap();
        assert!(!old.local_voice_enabled && old.local_voice_id.is_none() && old.enabled);
        let patch: settings::SettingsPatch =
            serde_json::from_str(r#"{"localVoiceEnabled":true,"localVoiceId":"x"}"#).unwrap();
        assert_eq!(
            (patch.local_voice_enabled, patch.local_voice_id.as_deref()),
            (Some(true), Some("x"))
        );
    }
}
