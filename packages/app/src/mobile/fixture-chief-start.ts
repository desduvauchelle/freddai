// Captured by scripts/tests/chief-start/run.py: a real host and the real MCP bridge, with a scripted agent as Master Chief. Do not edit by hand.
// The project id is replaced by the fixture's own, and the sandbox's "Connected services are unavailable" notice (no network there) is left out.
import type { Message } from '../desktop/types';

export const CHIEF_START_THREADS = [
  {
    "id": "5c1cac18-4d73-4d46-92b2-acc958d62de6",
    "title": "Chat bubble colors in Settings"
  },
  {
    "id": "4edbb03c-8477-4dca-979e-296c1909e66a",
    "title": "Larger chat text"
  }
];

export const CHIEF_START_MESSAGES = [
  {
    "id": "0d847033-a217-4558-9790-e68d45ecd8c9",
    "role": "user",
    "text": "Can we make the user chat bubbles in a color that we can change in the settings?",
    "origin": "user",
    "at": 1798337526267
  },
  {
    "id": "m-1-4428772672-0",
    "role": "tool",
    "text": "{\n  \"type\": \"tool_use\",\n  \"id\": \"toolu_bubbles-1226_Chat_bubble_colors_in_Settings\",\n  \"name\": \"mcp__freddai__freddai_start_task\",\n  \"input\": {\n    \"title\": \"Chat bubble colors in Settings\",\n    \"prompt\": \"Change chat bubble styling in the Freddai app (desktop and mobile). User message bubbles get a color that can be changed in Settings; AI responses get no bubble, except the voice wrapper during calls.\",\n    \"request_id\": \"bubbles-1226\",\n    \"category\": \"coding\",\n    \"difficulty\": \"normal\",\n    \"user_requested\": true\n  }\n}",
    "at": 1798337526409
  },
  {
    "id": "result-toolu_bubbles-1226_Chat_bubble_colors_in_Settings",
    "role": "tool",
    "text": "{\n  \"type\": \"tool_result\",\n  \"tool_use_id\": \"toolu_bubbles-1226_Chat_bubble_colors_in_Settings\",\n  \"is_error\": false,\n  \"content\": \"{\\\"thread\\\":\\\"5c1cac18-4d73-4d46-92b2-acc958d62de6\\\",\\\"link\\\":\\\"freddai://thread/5c1cac18-4d73-4d46-92b2-acc958d62de6\\\",\\\"category\\\":\\\"coding\\\",\\\"level\\\":\\\"normal\\\",\\\"routing\\\":\\\"auto: caller rated normal\\\",\\\"title\\\":\\\"Change chat bubble styling in the Freddai app…\\\",\\\"project\\\":\\\"freddai\\\",\\\"status\\\":\\\"starting\\\",\\\"permission_mode\\\":\\\"bypass\\\",\\\"project_note\\\":\\\"No project was given, so this was started in freddai, the only project the task names. Always pass project.\\\"}\"\n}",
    "at": 1798337526502
  },
  {
    "id": "m-2-4428772672-0",
    "role": "assistant",
    "text": "Started: [Change chat bubble styling in the Freddai app…](freddai://thread/5c1cac18-4d73-4d46-92b2-acc958d62de6).",
    "at": 1798337526503
  },
  {
    "id": "c666f54a-5297-4275-9356-465196f30b39",
    "role": "user",
    "text": "Also give me larger text in chats.",
    "origin": "user",
    "at": 1798337526900
  },
  {
    "id": "m-1-4449924544-0",
    "role": "tool",
    "text": "{\n  \"type\": \"tool_use\",\n  \"id\": \"toolu_bubbles-1226_Larger_chat_text\",\n  \"name\": \"mcp__freddai__freddai_start_task\",\n  \"input\": {\n    \"title\": \"Larger chat text\",\n    \"prompt\": \"Make the chat text size adjustable in Freddai.\",\n    \"request_id\": \"bubbles-1226\",\n    \"category\": \"coding\",\n    \"difficulty\": \"normal\",\n    \"user_requested\": true\n  }\n}",
    "at": 1798337526992
  },
  {
    "id": "result-toolu_bubbles-1226_Larger_chat_text",
    "role": "tool",
    "text": "{\n  \"type\": \"tool_result\",\n  \"tool_use_id\": \"toolu_bubbles-1226_Larger_chat_text\",\n  \"is_error\": false,\n  \"content\": \"{\\\"thread\\\":\\\"4edbb03c-8477-4dca-979e-296c1909e66a\\\",\\\"link\\\":\\\"freddai://thread/4edbb03c-8477-4dca-979e-296c1909e66a\\\",\\\"category\\\":\\\"coding\\\",\\\"level\\\":\\\"normal\\\",\\\"routing\\\":\\\"auto: caller rated normal\\\",\\\"title\\\":\\\"Make the chat text size adjustable in Freddai\\\",\\\"project\\\":\\\"freddai\\\",\\\"status\\\":\\\"starting\\\",\\\"permission_mode\\\":\\\"bypass\\\",\\\"request_id\\\":\\\"bubbles-1226-retry-5cb3ebdccd66\\\",\\\"retry\\\":{\\\"reason\\\":\\\"request_id bubbles-1226 was already used with different arguments; use a new request_id\\\",\\\"previous_request_id\\\":\\\"bubbles-1226\\\",\\\"request_id\\\":\\\"bubbles-1226-retry-5cb3ebdccd66\\\",\\\"note\\\":\\\"The first attempt did not start anything; Freddai retried once with a fresh request_id and this thread started. Do not start it again.\\\"},\\\"project_note\\\":\\\"No project was given, so this was started in freddai, the only project the task names. Always pass project.\\\"}\"\n}",
    "at": 1798337527045
  },
  {
    "id": "m-2-4449924544-0",
    "role": "assistant",
    "text": "Started: [Make the chat text size adjustable in Freddai](freddai://thread/4edbb03c-8477-4dca-979e-296c1909e66a).",
    "at": 1798337527045
  },
  {
    "id": "c4b850e9-57a4-468f-8ac1-8b854ea6dae4",
    "role": "user",
    "text": "And rebuild the docs with the agent that is gone.",
    "origin": "user",
    "at": 1798337527323
  },
  {
    "id": "m-1-4398249600-0",
    "role": "tool",
    "text": "{\n  \"type\": \"tool_use\",\n  \"id\": \"toolu_docs-1226_Rebuild_the_docs_site\",\n  \"name\": \"mcp__freddai__freddai_start_task\",\n  \"input\": {\n    \"title\": \"Rebuild the docs site\",\n    \"prompt\": \"Rebuild the docs site in Freddai.\",\n    \"request_id\": \"docs-1226\",\n    \"account\": \"removed-agent\",\n    \"category\": \"coding\",\n    \"difficulty\": \"normal\",\n    \"user_requested\": true\n  }\n}",
    "at": 1798337527405
  },
  {
    "id": "result-toolu_docs-1226_Rebuild_the_docs_site",
    "role": "tool",
    "text": "{\n  \"type\": \"tool_result\",\n  \"tool_use_id\": \"toolu_docs-1226_Rebuild_the_docs_site\",\n  \"is_error\": true,\n  \"content\": \"{\\\"ok\\\":false,\\\"error\\\":\\\"The selected account no longer exists. Choose another explicitly. (Freddai tried twice; nothing is running)\\\",\\\"started\\\":false,\\\"next_step\\\":\\\"No task is running from this call. In this same reply, tell the user that it did not start and why, even if you do something else about it. Say a task is running only after a start returned a thread id.\\\"}\"\n}",
    "at": 1798337527460
  },
  {
    "id": "m-2-4398249600-0",
    "role": "assistant",
    "text": "Rebuild the docs site did not start: that agent is no longer set up.",
    "at": 1798337527460
  }
] as Message[];
