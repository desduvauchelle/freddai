"use client";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { story } from "@/i18n/dictionaries/en";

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

const tasks = ["Trailer export", "New homepage", "Customer research"];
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

function Before({ id }: { id: string }) {
  switch (id) {
    case "listen":
      return (
        <div className="callpanel">
          <small>Me · mid-sentence</small>
          <Wave />
          <p>{original}”</p>
          <div className="response">
            <b>AI cuts in</b> “Sure! Dear team…”
          </div>
        </div>
      );
    case "show-and-tell":
      return (
        <div className="snaps">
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
        </div>
      );
    case "office":
      return (
        <div className="unknown">
          {tasks.map((task, i) => (
            <div key={task}>
              <div className="bar">
                <i />
                {task}
              </div>
              <b>?</b>
            </div>
          ))}
        </div>
      );
    case "threads":
      return (
        <div className="lostchat">
          <div>Fix it.</div>
          <div>OK.</div>
          <span aria-hidden>· · ·</span>
        </div>
      );
    case "agents":
      return (
        <div className="limitpanel">
          <b>
            Claude <span>Limit reached</span>
          </b>
          <div className="meter">
            <i />
          </div>
          <b>
            Codex <span>88% left</span>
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
          {[
            "How many leads came in?",
            "Who still needs a reply?",
            "And the proposals?",
          ].map((q) => (
            <div key={q}>{q}</div>
          ))}
        </div>
      );
    default:
      return (
        <div className="remote">
          <small>New cloud machine</small>
          {["GitHub", "Drive", "Slack"].map((t) => (
            <div key={t}>
              <b>{t}</b>
              <span>Sign in again</span>
            </div>
          ))}
          <div className="response">
            MFA code <b>_ _ _ &nbsp; _ _ _</b>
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
          <div className="listenon">
            <b>Shut Up and Listen</b>
            <strong>✓ ON</strong>
          </div>
          <Wave />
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
          <p key={n}>
            {done
              ? "Codex · I’ll check at 375 px."
              : "Claude Code · Limit reached"}
          </p>
          <button onClick={() => act(done ? 0 : 1)}>
            {done ? "Reset demo ↻" : "Switch to Codex →"}
          </button>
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
    default:
      return (
        <div className="macdemo">
          <small>My Mac · Already signed in</small>
          <div className="renderdemo">
            <div className="laptop">
              <div className="landscape">
                <div className="sunset" />
                <strong>
                  Pacific
                  <br />
                  Coast
                </strong>
              </div>
              <small>{done ? "Revising" : "Rendering"}</small>
              <div className="meter">
                <i style={{ width: (done ? 24 : 42 + phase * 20) + "%" }} />
              </div>
            </div>
            <div className="phonemock">
              <small>Phone</small>
              <b>Trailer cut</b>
              <p>
                {done
                  ? "“Trim the intro by 3s.”"
                  : "The intro runs a little long."}
              </p>
              <button onClick={() => act(done ? 0 : 1)}>
                {done ? "Sent ✓" : "Trim 3s ↑"}
              </button>
            </div>
          </div>
        </div>
      );
  }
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
          ][index],
        } as CSSProperties
      }
    >
      <div className="runwidth">
        <div className="comparetop">
          <div>
            <p className="track">
              0{index + 1} / {item.feature}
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
            <h3>Before</h3>
            <p>{item.before}</p>
            <div className="theater" key={run}>
              <Before id={item.id} />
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
            <h3>With Freddai</h3>
            <p>{item.after}</p>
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
