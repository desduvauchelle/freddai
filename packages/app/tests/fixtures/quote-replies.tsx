// Offline fixture: ThreadTranscript with scripted Master Chief conversations that carry quote replies.
// Select a scenario with ?case=stacked|missing|older|normal|concurrent|error|reload; add ?mobile for compact density and &theme=dark for dark.
// No accounts, provider turns or native bridge.
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ScrollArea } from '@freddai/ui/components/scroll-area';
import type { Message, Quote } from '@freddai/shared/agent/types';
import type { OriginalMessage } from '../../src/conversation/quote';
import { ThreadTranscript } from '../../src/conversation/ThreadTranscript';
import { ThreadLinksContext, type ThreadLinks } from '../../src/conversation/ThreadLinksContext';
import { buildQuote } from '../../src/conversation/quote';
import '@freddai/ui/styles.css';
import '../../src/workspace.css';
import '../../src/desktop/desktop.css';
import '../../src/mobile/mobile.css';
import '../../src/appearance/appearance.css';
import '../../src/desktop/themes.css';

const params = new URLSearchParams(location.search);
const compact = params.has('mobile') || params.get('density') === 'compact';
const scenario = params.get('case') ?? 'stacked';
const dark = params.get('theme') === 'dark';
document.documentElement.classList.toggle('dark', dark);
document.documentElement.dataset.freddaiAppearance = dark ? 'dark' : 'light';
document.documentElement.dataset.freddaiTheme = 'neutral';

/** Real quote shape: author is the message role ("user"), excerpt comes from the app's own quoteExcerpt. */
const excerpt = (text: string) => buildQuote({ id: '', role: 'user', text }).excerpt;
const user = (id: string, text: string): Message => ({ id, role: 'user', text });
const say = (id: string, text: string): Message => ({ id, role: 'assistant', text });
const tool = (id: string, name: string, input: object): Message => ({ id, role: 'tool', text: JSON.stringify({ type: 'tool_use', id: `use-${id}`, name, input }, null, 2) });
const youQuote = (m: Message): Quote => buildQuote(m);

const VOICE_TAG = '<voice-call>Live voice call. Use Freddy for any spoken self-reference by name, keep replies short and speakable.</voice-call>';
const voiceText = `And in Paradise, can you tell for the iPhone thread that I'm back on the network and he can try to reinstall it. ${VOICE_TAG}`;
const faqText = "I'm a little bit worried that that's the output, seeing that it has a bunch of freaking FAQs. frequently ask questions, I have a bunch of demos for this kind of response, and this response is nothing like them. Please make Lucy follow my existing examples and the verified links instead of inventing a FAQ section.";
const chip = (id: string, label: string) => `[${label}](freddai://thread/${id})`;

const voiceMsg = user('phone:1fd05a2b', voiceText);
const faqMsg = user('phone:a18e5f0a', faqText);
/** The stale quote exactly as old threads stored it: the raw instruction block is inside the excerpt. */
const rawVoiceQuote: Quote = { id: 'phone:1fd05a2b', author: 'user', excerpt: voiceText };
const fillers = (n: number, tag: string): Message[] => Array.from({ length: n }, (_, i) => [
  user(`${tag}-u${i}`, `Filler question ${i + 1}: what is the status of the ${['deploy', 'invoice run', 'calendar sync', 'backup', 'inbox sweep', 'demo build'][i % 6]}?`),
  say(`${tag}-a${i}`, `Checked. The ${['deploy', 'invoice run', 'calendar sync', 'backup', 'inbox sweep', 'demo build'][i % 6]} is fine and nothing needs your attention right now.`),
]).flat();
const fiveTools = (tag: string): Message[] => ['freddai_read_thread', 'freddai_list_threads', 'Bash', 'freddai_start_task', 'freddai_handoff_request'].map((name, i) => tool(`${tag}-t${i}`, name, { step: i + 1 }));
const REPLY = `Saved that guidance in LC Agent's memory and requested a rewrite using your existing examples and verified links.\n\n${chip('6eae31bf', 'Review Latest Lucy Email Reply')}\n\nNothing has been sent.`;

type Scenario = { messages: Message[] };
/** Full text the fake host returns for originals that are not in the loaded messages. */
const originals = new Map<string, string>([['phone:a18e5f0a', `${faqText} That is the closing sentence only the full message has.`]]);

function build(name: string): Scenario {
  switch (name) {
    case 'callbacks': {
      const brief = user('brief', 'Review the launch brief for broken links. Keep the original wording and send me the corrected link.');
      const chart = user('chart', 'Chart attendance for the last four workshops. Include the Friday session and use confirmed bookings only.');
      const callback = (request: Message, title: string) => ({
        id: 'wake-' + request.id, targets: [{ thread: 'work-' + request.id, title, state: 'done', trigger: youQuote(request) }],
      });
      const first = callback(chart, 'Workshop attendance');
      const second = callback(brief, 'Launch brief');
      return { messages: [
        brief, chart, user('lunch', 'Where are we meeting for lunch?'), say('place', 'The garden café, at noon.'),
        { ...user('wake', 'Delegated notice (not a user message): done'), origin: 'host', callback: first },
        { ...say('comment', 'Friday had the strongest turnout.'), callback: first },
        { ...tool('read', 'freddai_read_thread', {}), callback: first },
        { ...say('graph', '![Confirmed bookings](https://example.test/workshops.png)'), callback: first, quotes: [youQuote(chart)] },
        user('other', 'Is the terrace open?'), say('reply', 'Yes, until 3 pm.'),
        { ...say('report', 'I fixed two broken links in the [launch brief](https://example.test/brief). The wording is unchanged.\n\nfreddai://thread/work-brief'),
          origin: 'host', callback: second, report_back: { kind: 'report_back', mode: 'result', thread: 'work-brief', todo: 'brief', state: 'done' } },
        tool('running', 'freddai_list_threads', {}),
      ] };
    }
    case 'latest':
    case 'earlier': {
      const request = user('brief', 'Ask the team to check the launch brief.');
      return { messages: [
        request, tool('t1', 'freddai_start_task', { title: 'Review brief' }),
        say('ack', 'I started the review.'),
        ...(name === 'earlier' ? [user('dates', 'What time is the walkthrough?'), say('time', 'Thursday at 10 am.')] : []),
        { id: 'end', role: 'notice', text: 'Call ended' },
        { id: 'wake', role: 'user', origin: 'host', text: 'Delegated notice (not a user message): Review finished' },
        tool('t2', 'freddai_read_thread', {}),
        { ...say('report', 'The team found two broken links in the brief. Both are fixed.'), quotes: [youQuote(request)] },
      ] };
    }
    case 'stacked': return { messages: [
      voiceMsg, say('a-voice', 'I\'ll tell the iPhone thread to retry the reinstall.'),
      ...fillers(5, 'f1'),
      faqMsg, say('a-faq', "I'll send the correction to LC Agent and save it for future demo requests."),
      user('next', 'Check the schedule too.'), ...fiveTools('s'),
      { id: 'a-reply', role: 'assistant', text: REPLY, quotes: [rawVoiceQuote, youQuote(faqMsg)] },
    ] };
    case 'missing':
    case 'error': return { messages: [
      voiceMsg, say('a-voice', 'I\'ll tell the iPhone thread to retry the reinstall.'),
      ...fillers(5, 'f1'),
      faqMsg, say('a-faq', "I'll send the correction to LC Agent and save it for future demo requests."),
      ...fiveTools('s'),
      { id: 'a-reply', role: 'assistant', text: REPLY, quotes: [{ id: 'phone:gone', author: 'user', excerpt: excerpt(faqText) }] },
    ] };
    case 'reload': return { messages: [
      ...fillers(5, 'f1'), user('r-u9', 'Any news on that yet?'),
      ...fiveTools('s'),
      { id: 'a-reply', role: 'assistant', text: REPLY, quotes: [rawVoiceQuote, { id: 'phone:a18e5f0a', author: 'user', excerpt: excerpt(faqText) }] },
    ] };
    case 'older': {
      const long = user('phone:old1', 'Here is the long brief from earlier. ' + 'Lucy should follow the existing demo examples, keep the tone plain, use only verified links and never invent sections that are not in the reference replies. '.repeat(6));
      originals.set(long.id, long.text);
      return {
        messages: [...fillers(5, 'f1'), ...fiveTools('s'),
          { id: 'a-reply', role: 'assistant', text: `Applied the brief from earlier.\n\n${chip('6eae31bf', 'Review Latest Lucy Email Reply')}\n\nNothing has been sent.`, quotes: [youQuote(long)] }],
      };
    }
    case 'normal': {
      const adjacent = user('phone:adj1', 'Please rebuild the demo build now.');
      const early = user('phone:early1', 'Please remember that demo replies must never include a FAQ section.');
      return { messages: [
        user('n-u0', 'What is on my calendar tomorrow?'), say('n-a0', 'You have two meetings: standup at 9 and a demo review at 14:00.'),
        early, say('n-a1', 'Noted, no FAQ sections in demo replies.'),
        ...fillers(3, 'f1'),
        { id: 'n-a2', role: 'assistant', text: 'Following your earlier rule, I left the FAQ out of the draft.', quotes: [youQuote(early)] },
        // Directly adjacent: the quoted user message is right above (tool rows only in between), so this reply shows no quote.
        adjacent, tool('n-t1', 'Bash', { step: 1 }),
        { id: 'n-a3', role: 'assistant', text: 'Done: the demo build is rebuilt.', quotes: [youQuote(adjacent)] },
      ] };
    }
    case 'concurrent': {
      const q1 = user('phone:c1', 'Ask the iPhone thread to reinstall the build once I am back on the network.');
      const q2 = user('phone:c2', 'Have LC Agent rewrite the Lucy email using the verified demo links.');
      const q3 = user('phone:c3', 'And get the Android thread to rerun the layout tests please.');
      return { messages: [
        q1, say('c-a1', 'Sent to the iPhone thread.'), ...fillers(2, 'f1'),
        q2, say('c-a2', 'Sent to LC Agent.'), ...fillers(2, 'f2'),
        q3, say('c-a3', 'Sent to the Android thread.'),
        user('newer', 'Any other updates?'),
        { id: 'c-reply', role: 'assistant', text: `All three threads finished.\n\n${chip('1a1a1a1a', 'iPhone reinstall')}\n\n${chip('2b2b2b2b', 'Lucy email rewrite')}\n\n${chip('3c3c3c3c', 'Android layout tests')}`, quotes: [youQuote(q1), youQuote(q2), youQuote(q3)] },
      ] };
    }
    default: throw new Error(`unknown case ${name}`);
  }
}

const titles: Record<string, string> = { '6eae31bf': 'Review Latest Lucy Email Reply', '1a1a1a1a': 'iPhone reinstall', '2b2b2b2b': 'Lucy email rewrite', '3c3c3c3c': 'Android layout tests' };
const links: ThreadLinks = { openThread: id => { document.body.dataset.openThread = id; }, threadInfo: id => titles[id] ? { title: titles[id], status: 'done' } : undefined };

const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
async function fetchMessage(id: string): Promise<OriginalMessage> {
  await wait(300);
  if (scenario === 'error') throw new Error('Host unreachable (fixture)');
  const text = originals.get(id);
  return text && scenario !== 'missing' ? { found: true, text } : { found: false };
}

function Fixture() {
  const [scn] = useState(() => build(scenario));
  const [messages] = useState<Message[]>(scn.messages);
  return <ThreadLinksContext.Provider value={links}>
    <ThreadTranscript masterChief={!params.has('ordinary')} active={params.has('live')} density={compact ? 'compact' : 'comfortable'} agentName="Master Chief" threadId="fixture-thread" messages={messages} fetchMessage={fetchMessage} />
  </ThreadLinksContext.Provider>;
}

createRoot(document.getElementById('root')!).render(
  <div className={compact ? '' : 'native-workspace'} style={{ height: '100vh' }}>
    <ScrollArea className={compact ? 'companion-body' : undefined} style={{ height: '100%' }} viewportProps={{ className: 'chat-transcript' }}><Fixture /></ScrollArea>
  </div>,
);
