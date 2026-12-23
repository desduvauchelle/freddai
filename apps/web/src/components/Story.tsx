"use client";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { story } from "@/i18n/dictionaries/en";
import { BrandMark } from "@/components/BrandMark";

function Wave() {
  return (
    <div className="sound" aria-hidden>
      {Array.from({ length: 44 }, (_, i) => (
        <i
          key={i}
          style={{
            height:
              10 +
              Math.round(
                84 * Math.sin(i * 0.82) ** 2 * (0.6 + 0.4 * Math.cos(i * 0.4)),
              ) +
              "%",
            animationDelay: -i * 0.09 + "s",
          }}
        />
      ))}
    </div>
  );
}

export function Studio() {
  return (
    <div className="studio" aria-hidden="true">
      <div className="burst" />
      <div className="window officefloat">
        <div className="bar">
          <i />
          Virtual Office
        </div>
        <div className="officecrop">
          <img
            src="/screenshots/desktop.png"
            alt=""
            width="1200"
            height="760"
            fetchPriority="high"
          />
        </div>
      </div>
      <div className="pointercard">
        <span>✳</span> Show and Tell <b>●</b>
      </div>
      <div className="mascot">
        <img src="/brand/dormouse.svg" alt="" width="270" height="270" />
      </div>
      <div className="window talkfloat">
        <div className="bar">
          <i />
          Just listen
        </div>
        <Wave />
        <p>Take your time…</p>
      </div>
      <svg
        className="arrowart"
        viewBox="0 0 100 110"
        fill="none"
        stroke="currentColor"
        strokeWidth="5"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M79 6C107 46 51 83 45 52C39 21 101 34 57 76L11 98M34 103L8 99L16 73" />
      </svg>
      <span className="glint">✦</span>
      <span className="glint two">✦</span>
    </div>
  );
}

export function PingPong() {
  const c = story.pingpong;
  const rot = (k: number) => [...c.names.slice(k), ...c.names.slice(0, k)];
  return (
    <section className="pingpong" aria-labelledby="pingpong-title">
      <div className="runwidth pingwrap">
        <div className="pingtext">
          <h2 id="pingpong-title">{c.title}</h2>
          <p>{c.body}</p>
        </div>
        <div className="pingart" aria-hidden="true">
          <img className="pingmouse" src="/brand/dormouse.svg" alt="" width="200" height="200" loading="lazy" />
          <div className="pingsign left">
            <small>{c.signLeft}</small>
            <span className="swap">
              {rot(0).map((n) => (
                <b key={n}>{n}</b>
              ))}
            </span>
          </div>
          <div className="pingsign right">
            <small>{c.signRight}</small>
            <span className="swap">
              {rot(1).map((n) => (
                <b key={n}>{n}</b>
              ))}
            </span>
          </div>
          <div className="pingtable">
            <div className="pingtop" />
            <div className="pingnet" />
            <div className="pingleg a" />
            <div className="pingleg b" />
            <div className="pingtrack">
              <i className="pingball" />
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

export function LockIn() {
  const c = story.lockin;
  return (
    <section className="lockin" aria-labelledby="lockin-title">
      <div className="runwidth lockwrap">
        <div className="locktext">
          <p className="track">{c.eyebrow}</p>
          <h2 id="lockin-title">{c.title}</h2>
          <p className="lockbody">{c.body}</p>
          <p className="locknote">{c.note}</p>
        </div>
        <div className="lockart" aria-hidden="true">
          <ul className="lockkept">
            {c.kept.map((t) => (
              <li key={t}>
                <b>✓</b> {t}
              </li>
            ))}
          </ul>
          <div className="lockrow">
            <span className="locktag">{c.tag}</span>
            {c.agents.map((a) => (
              <span key={a} className="lockagent">
                {a}
              </span>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

const tasks = ["Trailer export", "New homepage", "Customer research"];
const agentFor = ["claude-code", "codex", "claude-code"] as const;
const replies = [
  "Rendering the last scene.",
  "Waiting for a headline.",
  "12 interviews summarized.",
];
const prompts = ["Add the date", "Shorten the title", "Add an RSVP button"];
const original = "“Draft a note to the team…";

function Poster({ fixed }: { fixed: boolean }) {
  return (
    <div className={"poster" + (fixed ? " revised" : "")}>
      {fixed && <span>FRI 19 JUN</span>}
      <b>{fixed ? "Jazz at dusk" : "An evening of jazz at dusk"}</b>
      {fixed && <strong>RSVP ↗</strong>}
    </div>
  );
}

function Before({ id, phase }: { id: string; phase: number }) {
  switch (id) {
    case "listen":
      return (
        <div className="callpanel">
          <div className="cap head">Voice call with my AI agent</div>
          <small>Me · mid-sentence</small>
          <Wave />
          <p>{original}”</p>
          <div className="cap pausemark">
            <i aria-hidden /> Thinking…
          </div>
          <div className="response">
            <div className="cap">AI starts on half the request</div>
            <b>AI cuts in</b> “Sure! Dear team…”
          </div>
        </div>
      );
    case "show-and-tell":
      return (
        <div className="snaps">
          <div className="cap head">My page · /events</div>
          {prompts.map((label, i) => (
            <div key={label}>
              <div className="thumbnail" aria-hidden>
                <Poster fixed={false} />
              </div>
              <div>
                <small>Screenshot {i + 1} · /events</small>
                <b>{label}.</b>
              </div>
            </div>
          ))}
          <div className="cap foot">One screenshot + one typed note per fix</div>
        </div>
      );
    case "office":
      return (
        <div className="unknown">
          {tasks.map((task, i) => (
            <div key={task}>
              <div className="who">
                <span>{task}</span>
                <BrandMark
                  brand={agentFor[i]}
                  height={18}
                  lazy
                />
              </div>
              <b>?</b>
            </div>
          ))}
          <div className="cap">Which ones are still working?</div>
        </div>
      );
    case "threads":
      return (
        <div className="lostchat">
          <div>Fix it.</div>
          <div>OK.</div>
          <div className="cap later">Later…</div>
          <span aria-hidden>· · ·</span>
          <div className="cap lost" data-shown={phase === 2}>
            Where is that chat? Was it fixed?
          </div>
        </div>
      );
    case "agents":
      return (
        <div className="limitpanel">
          <p className="taskstrip">Task: review the mobile menu · stopped</p>
          <b>
            <BrandMark brand="claude" height={22} lazy /> <span>Limit reached</span>
          </b>
          <div className="meter">
            <i />
          </div>
          <b>
            <BrandMark brand="codex" height={22} lazy /> <span>88% left</span>
          </b>
          <div className="meter">
            <i />
          </div>
          <div className="response">
            Missing skills, MCP connections and my review workflow.
          </div>
        </div>
      );
    case "boards":
      return (
        <div className="questions">
          <div className="cap">Asked again every time</div>
          {[
            "How many leads came in?",
            "Who still needs a reply?",
            "And the proposals?",
          ].map((q) => (
            <div key={q}>{q}</div>
          ))}
        </div>
      );
    case "cloud":
      return (
        <div className="emptycloud">
          <div className="cap head">In the cloud: an empty machine</div>
          <ul>
            {[
              "Blender, for 3D",
              "DaVinci Resolve, for video",
              "My music software",
              "My logins: sign in again",
            ].map((t) => (
              <li key={t}>
                <b>✗</b> {t}
              </li>
            ))}
          </ul>
        </div>
      );
    default:
      return (
        <div className="xp">
          <div className="cap head">My experience</div>
          <div className="xprow">
            <BrandMark brand="chatgpt" height={20} lazy />
            <span>Computer use</span>
            <em className="good">Worked for me</em>
          </div>
          <div className="xprow">
            <BrandMark brand="claude-code" height={20} lazy />
            <span>Computer use</span>
            <em className="wait">Still waiting</em>
          </div>
        </div>
      );
  }
}
function After({
  id,
  phase,
  n,
  act,
}: {
  id: string;
  phase: number;
  n: number;
  act: (next: number) => void;
}) {
  const done = n > 0;
  switch (id) {
    case "listen":
      return (
        <div className="callpanel">
          <div className="cap head">Voice call in Freddai</div>
          <div className="listenon">
            <b>Shut Up and Listen</b>
            <strong>✓ ON</strong>
          </div>
          <Wave />
          <div className="cap pausemark live">
            <i aria-hidden /> Still listening…
          </div>
          <p>
            {original} <span>and keep it under three lines.”</span>
          </p>
          <button onClick={() => act(done ? 0 : 1)}>
            {done ? "✓ Message sent" : "Send full thought ↑"}
          </button>
        </div>
      );
    case "show-and-tell":
      return (
        <div className="walkthrough">
          <div className="recording">
            <b>● Recording screen + voice</b>
            <Wave />
          </div>
          <p>
            “Put the date here, call it Jazz at dusk and add an RSVP button.”
          </p>
          <div className="edits">
            <Poster fixed={false} />
            <span aria-hidden>→</span>
            <Poster fixed />
          </div>
          <div className="cap">After the recording: tasks for my agent</div>
          <button onClick={() => act(done ? 0 : 1)} aria-expanded={done}>
            {done ? "Hide tasks ↑" : "View 3 tasks from recording ↓"}
          </button>
          {done && (
            <ol>
              {prompts.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ol>
          )}
        </div>
      );
    case "office": {
      const current = done ? n - 1 : phase;
      return (
        <div className="activity">
          <small>Virtual Office · Open a thread</small>
          <div className="cap">Every thread: running or idle</div>
          <div className="threadlist">
            {tasks.map((task, i) => (
              <button
                key={task}
                aria-pressed={i === current}
                onClick={() => act(i + 1)}
              >
                <b>{task}</b>
                <span>
                  {i === 0 ? (
                    <>
                      <i className="spinner" />
                      Running
                    </>
                  ) : (
                    <>○ Idle</>
                  )}
                </span>
              </button>
            ))}
          </div>
          <div key={current} className="threadnote">
            {replies[current]}
          </div>
        </div>
      );
    }
    case "threads": {
      const pinned = n % 2 === 1;
      return (
        <div className="pinboard">
          <small>Overview · Projects</small>
          <div className="cap">Every task under its project</div>
          <div className="pinstack">
            <div>Mobile app</div>
            <div className="selected">
              <div>
                <b>Website</b>
                <em>
                  <i className="spinner" />
                  Running
                </em>
                <span>Fix login redirect</span>
              </div>
              <button aria-pressed={pinned} onClick={() => act(n ^ 1)}>
                {pinned ? "Unpin" : "Pin ↑"}
              </button>
            </div>
            <div>Newsletter</div>
          </div>
          <button className="steer" onClick={() => act(n ^ 2)}>
            {n >= 2
              ? "Sent ✓  Test the fix on Safari"
              : "Ask to test on Safari →"}
          </button>
        </div>
      );
    }
    case "agents":
      return (
        <div className="agentdemo">
          <small>Website / Mobile review</small>
          <div className="samebrief">“Check the menu at phone width.”</div>
          <div className="sharedtools">
            <span>✓ Recent conversation</span>
            <span>✓ Shared skill · UI review</span>
            <span>✓ MCP · Freddai</span>
          </div>
          <div className="cap switched" data-shown={done}>
            Same thread, switched to Codex
          </div>
          <p key={n}>
            {done
              ? "Codex · I’ll check at 375 px."
              : "Claude Code · Limit reached"}
          </p>
          <button onClick={() => act(done ? 0 : 1)}>
            {done ? "Reset demo ↻" : "Switch to Codex →"}
          </button>
          <div className="cap agentlist">{story.comparisons.find((c) => c.id === "agents")?.agentList}</div>
        </div>
      );
    case "boards": {
      const pinned = n % 2 === 1,
        updated = n >= 2;
      return (
        <div className="sales">
          <small>
            {pinned ? "Dashboard / Pinned widget" : "Board / Sales pipeline"}
          </small>
          <div className="cap tags">
            <span>Asked once</span>
            <span className="sample">Sample data</span>
          </div>
          <p className="boardprompt">
            {updated
              ? "Updated · Three replies cleared, one new proposal"
              : pinned
                ? "Sales pipeline · On my dashboard"
                : "“Make me a sales dashboard.”"}
          </p>
          <div
            className={"graph" + (pinned ? " pinned" : "")}
            key={n + "-" + phase}
          >
            {["Leads", "Replies due", "Proposals"].map((label, i) => (
              <div key={label}>
                <b>{(updated ? [16, 3, 5] : [12, 6, 4])[i]}</b>
                <span>{label}</span>
                <i
                  style={{
                    width: (updated ? [95, 25, 43] : [72, 51, 33])[i] + "%",
                  }}
                />
              </div>
            ))}
          </div>
          <div className="actions">
            <button
              aria-pressed={pinned}
              onClick={() => act(pinned ? n - 1 : n + 1)}
            >
              {pinned ? "Unpin" : "Pin widget"}
            </button>
            <button onClick={() => act(updated ? n - 2 : n + 2)}>
              {updated ? "Reset data" : "Refresh ↻"}
            </button>
          </div>
        </div>
      );
    }
    case "cloud":
      return (
        <div className="macdemo">
          <div className="laptop">
            <div className="cap head">My Mac</div>
            <div className="cap">Examples of what is already on it</div>
            <ul className="haveit">
              {["Blender", "DaVinci Resolve", "Music software", "Signed in"].map(
                (t) => (
                  <li key={t}>
                    <b>✓</b> {t}
                  </li>
                ),
              )}
            </ul>
            <small className="macstatus">
              {done ? "Working on it" : "Waiting for a message"}
            </small>
          </div>
          <div className="phonemock">
            <small>My phone</small>
            <p>“Trim the intro by 3s.”</p>
            <button onClick={() => act(done ? 0 : 1)}>
              {done ? "Sent ✓" : "Send ↑"}
            </button>
          </div>
        </div>
      );
    default:
      return <ComputerUseDemo phase={phase} />;
  }
}

const cuSteps = [
  { at: 300, step: 1 },
  { at: 1250, step: 2 },
  { at: 1550, step: 3 },
  { at: 2950, step: 4 },
  { at: 3900, step: 5 },
  { at: 4250, step: 6 },
];
const cuLabels = [
  "Ready",
  "Going to Title",
  "Click",
  "Typing",
  "Going to Save",
  "Click",
  "Done",
];
const cuText = "Jazz at dusk";
const CU_DONE = 6;
function ComputerUseDemo({ phase }: { phase: number }) {
  const [step, setStep] = useState(CU_DONE);
  const [typed, setTyped] = useState(cuText.length);
  const timers = useRef<number[]>([]);
  function clear() {
    timers.current.forEach((t) => {
      clearTimeout(t);
      clearInterval(t);
    });
    timers.current = [];
  }
  function start() {
    clear();
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setStep(CU_DONE);
      setTyped(cuText.length);
      return;
    }
    setStep(0);
    setTyped(0);
    for (const { at, step: s } of cuSteps)
      timers.current.push(window.setTimeout(() => setStep(s), at));
    timers.current.push(
      window.setTimeout(() => {
        let n = 0;
        const iv = window.setInterval(() => {
          n += 1;
          setTyped(n);
          if (n >= cuText.length) clearInterval(iv);
        }, 105);
        timers.current.push(iv);
      }, 1700),
    );
  }
  // phase 0 means the scene (scroll into view or Replay) just started this demo.
  const justStarted = phase === 0;
  useEffect(() => {
    if (justStarted) start();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [justStarted]);
  useEffect(() => clear, []);
  return (
    <div className="cudemo">
      <div className="cuhead">
        <span className="cap">Illustration</span>
        <button onClick={start}>Run it ▶</button>
      </div>
      <div className="cuwin">
        <div className="cubar">
          <i /> My Mac
        </div>
        <div className="cuform" data-step={step}>
          <b>New event</b>
          <label>
            <span>Title</span>
            <em className="cufield title">
              {typed > 0 ? cuText.slice(0, typed) : ""}
              {step === 3 && <u aria-hidden="true" />}
            </em>
          </label>
          <label>
            <span>Date</span>
            <em className="cufield" />
          </label>
          <div className="cusave">
            <span className="cubtn">Save</span>
            <strong data-shown={step >= CU_DONE}>✓ Saved</strong>
          </div>
          <div className="cucursor" aria-hidden="true">
            <span className="cupin">
              <img src="/brand/dormouse.svg" alt="" width="26" height="26" />
              {cuLabels[step]}
            </span>
          </div>
        </div>
      </div>
      <div className="cap same">Same tools for: Claude Code · Codex · Local model</div>
    </div>
  );
}

type Comparison = (typeof story.comparisons)[number];
function ComparisonScene({ item, index }: { item: Comparison; index: number }) {
  const ref = useRef<HTMLElement>(null);
  const [phase, setPhase] = useState(2);

  const [selection, select] = useState(0);
  const [run, setRun] = useState(0);
  const [playing, play] = useState(false);
  const manual = useRef(false);
  useEffect(() => {
    const el = ref.current!;
    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    function stop() {
      if (motion.matches) {
        play(false);
        setPhase(2);
      }
    }
    motion.addEventListener("change", stop);
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          observer.disconnect();
          if (!motion.matches && !manual.current) {
            setPhase(0);

            play(true);
          }
        }
      },
      { rootMargin: "-14% 0px -23% 0px" },
    );
    observer.observe(el.querySelector(".pair")!);
    return () => {
      observer.disconnect();
      motion.removeEventListener("change", stop);
    };
  }, []);
  useEffect(() => {
    if (!playing) return;
    const timers = [
      window.setTimeout(() => setPhase(1), 900),
      window.setTimeout(() => setPhase(2), 1800),
      window.setTimeout(() => play(false), 3600),
    ];
    return () => timers.forEach((t) => clearTimeout(t));
  }, [playing, run]);
  function finish() {
    manual.current = true;
    play(false);
    setPhase(2);
  }
  function replay() {
    manual.current = true;
    select(0);
    setRun((r) => r + 1);
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
      finish();
      return;
    }
    setPhase(0);

    play(true);
  }
  return (
    <section
      className="comparison"
      onFocusCapture={(e) => {
        if (playing && e.target.matches(":focus-visible")) finish();
      }}
      id={item.id}
      aria-labelledby={item.id + "-title"}
      ref={ref}
      data-playing={playing}

      data-phase={phase}
      style={
        {
          "--wash": [
            "#c7c2ff",
            "#ffd777",
            "#c8eeb0",
            "#adddff",
            "#ffb5a0",
            "#cecbff",
            "#ffdf9e",
            "#b9ecd9",
          ][index],
        } as CSSProperties
      }
    >
      <div className="runwidth">
        <div className="comparetop">
          <div>
            <p className="track">
              0{index + 1} / {item.track ?? item.feature}
            </p>
            <h2 id={item.id + "-title"}>{item.title}</h2>
          </div>
          <button
            className="rerun"
            aria-label={"Replay " + item.feature}
            onClick={replay}
          >
            ↻ Replay
          </button>
        </div>
        <div className="pair">
          <div className="half past">
            <h3>{story.labels.before}</h3>
            <div className="copy">
              <h4 className="blocklabel">{story.labels.situation}</h4>
              <p>{item.situation}</p>
              <h4 className="blocklabel">{story.labels.wrong}</h4>
              <p>{item.wrong}</p>
            </div>
            <div className="theater" key={run}>
              <Before id={item.id} phase={phase} />
            </div>
          </div>
          <svg
            className="pairarrow"
            aria-hidden="true"
            viewBox="0 0 56 86"
            fill="none"
            stroke="currentColor"
            strokeWidth="4"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M10 5C47 14 54 47 34 50C11 53 29 8 46 44Q53 61 32 79L32 62M32 79L50 73" />
          </svg>
          <div className="half present">
            <h3>{story.labels.withFreddai}</h3>
            <div className="copy">
              <h4 className="featurename">{item.feature}</h4>
              <p>{item.after}</p>
            </div>
            <div className="theater" key={run}>
              <div className="product" aria-live={playing ? "off" : "polite"}>
                <After
                  id={item.id}
                  phase={phase}
                  n={selection}
                  act={(n) => {
                    finish();
                    select(n);
                  }}
                />
              </div>
            </div>
          </div>
        </div>
        {item.note && <p className="fineprint">{item.note}</p>}
      </div>
    </section>
  );
}
export function Story() {
  return (
    <div id="overview">
      {story.comparisons.map((item, i) => (
        <ComparisonScene key={item.id} item={item} index={i} />
      ))}
    </div>
  );
}
