// An action an AI proposed through the MCP, waiting for (or answered by) its
// owner (.specs/mcp-approvals.md). The server writes these words once; web and
// mobile only show them, so the two prompts cannot drift.

/** WRITE: approval, and YOLO mode covers it. DESTRUCTIVE: approval every
 *  time, never covered by YOLO mode. A read tool is never a row. */
export type McpApprovalTier = 'WRITE' | 'DESTRUCTIVE';

export type McpApprovalStatus =
  | 'PROPOSED'
  | 'APPROVED'
  | 'RUNNING'
  | 'DONE'
  | 'FAILED'
  | 'DENIED'
  | 'EXPIRED';

/** How a row came to be approved: the person was asked, or YOLO mode (the
 *  window they had opened for that assistant) let it through. */
export type McpApprovalVia = 'ASK' | 'WINDOW';

export const MCP_APPROVAL_PUSH_TYPE = 'mcp-approval';

/** The push's notification category and its two buttons (mobile
 *  usePushNotifications registers them), so a proposal is answered from the
 *  notification without opening the app. */
export const MCP_APPROVAL_CATEGORY = 'mcp-approval';
export const MCP_APPROVAL_ACTIONS = {
  approve: 'approve',
  deny: 'deny'
} as const;

/** The session tools a runner answers itself that write (.specs/mcp-approvals.md
 *  "Session tools the runner answers"). Under the gate the runner sends the
 *  call to the server first, as it is; the server holds it for the owner and,
 *  once approved, answers with RUNNER_TOOL_APPROVED, and only then does the
 *  runner run it. Its reads (list_runners, list_sessions, read_session,
 *  session_card) never go. */
export const RUNNER_SESSION_TOOL_TIERS = {
  link_card: 'WRITE',
  unlink_card: 'WRITE',
  set_work_path: 'WRITE',
  start_session: 'WRITE',
  message_session: 'WRITE',
  cancel_message: 'WRITE',
  end_session: 'DESTRUCTIVE'
} as const satisfies Record<string, McpApprovalTier>;

export const isRunnerSessionTool = (
  name: string
): name is keyof typeof RUNNER_SESSION_TOOL_TIERS =>
  Object.keys(RUNNER_SESSION_TOOL_TIERS).includes(name);

/** How the server's answer to an approved runner session tool starts; the
 *  rest is `{ tool, arguments }` as JSON. The runner runs it on seeing this. */
export const RUNNER_TOOL_APPROVED = 'factiii-runner-tool-approved:';

/** What the gate setting may be (SystemCache `mcpApprovalsGate`). */
export const MCP_APPROVALS_GATE_MODES = ['OFF', 'OUTSIDE', 'ALL'] as const;
export type McpApprovalsGateMode = (typeof MCP_APPROVALS_GATE_MODES)[number];

/** A proposal as the person's prompt and log read it. */
export type McpApprovalView = {
  id: string;
  /** Who asked, for matching: what "Deny all" and YOLO mode go by. */
  scope: string;
  /** Who asked: the assistant's name ("ChatGPT") or the runner session. */
  source: string;
  tool: string;
  tier: McpApprovalTier;
  /** The sentence: the action and its target. */
  action: string;
  /** What would be written, when the action writes text. */
  preview: string | null;
  status: McpApprovalStatus;
  via: McpApprovalVia;
  /** Why a run failed (the route's own message). */
  error: string | null;
  createdAt: Date;
  expiresAt: Date;
  decidedAt: Date | null;
};

/** YOLO mode, open for one assistant: every write it sends runs unasked. */
export type McpApprovalWindowView = {
  id: string;
  source: string;
  openedAt: Date;
  expiresAt: Date;
};

/** The line under the action: what kind of thing is being asked. */
export const mcpApprovalTierLine = (tier: McpApprovalTier): string =>
  tier === 'DESTRUCTIVE'
    ? 'Cannot be undone here, so it is asked every time, YOLO mode or not'
    : 'Changes something on Factiii';

/** How a proposal ended, for the log. */
export function mcpApprovalOutcome(row: {
  status: McpApprovalStatus;
  via: McpApprovalVia;
  decidedAt: Date | null;
}): string {
  const byWindow = row.via === 'WINDOW';
  switch (row.status) {
    case 'PROPOSED':
      return 'Waiting for you';
    case 'APPROVED':
      return 'Approved, waiting for the AI';
    case 'RUNNING':
      return 'Running';
    case 'DONE':
      return byWindow ? 'Done, in YOLO mode' : 'Approved and done';
    case 'FAILED':
      return byWindow ? 'In YOLO mode, then failed' : 'Approved, then failed';
    case 'DENIED':
      return 'Denied';
    default:
      // An approved row the AI never came back for is expired too.
      return row.decidedAt ? 'Approved, never run' : 'Expired, never answered';
  }
}
