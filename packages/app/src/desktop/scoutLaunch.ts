/** `launch` arguments for one of Scout's own agent runs: no project, marked `scout: true` so the host accepts it and runs it in Scout's workspace. */
export function scoutLaunchPayload(account: string, prompt: string, permissionMode: string, requestId: string) {
  return {
    project: null,
    account,
    prompt,
    existing: null,
    scout: true,
    options: { permission_mode: permissionMode, worktree: false, model: null, effort: null, speed: null, attachments: [], request_id: requestId },
  };
}
