import type { ChildProcess } from 'child_process';

import type {
  AskImage,
  BoardAgentActionMap,
  BoardConversationSummary
} from '../../domains/electron';
import {
  assertAgentSignedIn,
  checkAskImages,
  spawnAgent
} from '../board-agent-core/agent';
import { killTree } from '../board-agent-core/host-env';
import { buildPrompt } from '../board-agent-core/prompt';
import prompts from '../board-agent-core/prompts.json';
import type { AgentProvider } from '../board-agent-core/providers';
import { hasRepo } from '../board-agent-core/session';
import type { SpaceCore } from '../board-agent-core/space-core';
import type { AskRecord } from '../board-agent-core/state';
import { BoardConversations } from './board-conversations';

/** The CLI one Ask Board turn runs. Provider is locked to the conversation: a
 *  resume keeps its own; only a fresh conversation honors a newly picked one,
 *  and the board's own answers when nothing was picked. Exported for its
 *  test (codex-notice.test.ts). */
export function askTurnProvider(
  conversation: Pick<AskRecord, 'provider' | 'sessionId'> | undefined,
  picked: AgentProvider | undefined,
  boardProvider: AgentProvider
): AgentProvider {
  return (
    conversation?.provider ??
    (conversation?.sessionId ? undefined : picked) ??
    boardProvider
  );
}

/** Ask Board chat, driven by the space's configured provider CLI. */
export class ClaudeModeEngine {
  /** The Board AI's conversations (see board-conversations.ts). */
  private asks: BoardConversations;
  /** The headless CLI answering each conversation that has a turn in flight. */
  private askProcs = new Map<string, ChildProcess>();

  constructor(private core: SpaceCore) {
    this.asks = new BoardConversations(() => this.core.target());
  }

  // ── Board AI ("Ask Board") ──

  /** The CLI the next turn of a conversation runs, read without starting
   *  the turn (the engine's Codex notice asks before anything is recorded). */
  async askProvider(params: {
    provider?: AgentProvider;
    conversationId?: string;
  }): Promise<AgentProvider> {
    return askTurnProvider(
      await this.asks.find(params.conversationId),
      params.provider,
      this.core.agentProvider()
    );
  }

  async ask(
    params: {
      question: string;
      boardContext?: string;
      componentSchema?: string;
      provider?: AgentProvider;
      images?: AskImage[];
      conversationId?: string;
    },
    sendLog: (entry: { type: string; content: string }) => void
  ): Promise<string> {
    // Before anything is recorded: a refused image must not leave a turn
    // behind in the conversation.
    const images = checkAskImages(params.images);
    await this.core.ensureSpaceWorkspace();
    const conversation = await this.asks.beginTurn(params.conversationId);
    try {
      const provider = askTurnProvider(
        conversation,
        params.provider,
        this.core.agentProvider()
      );
      this.asks.setProvider(conversation, provider);
      const askCwd = this.boardCwd();
      await assertAgentSignedIn(provider, this.core.target());

      this.asks.addUserMessage(conversation, {
        role: 'user',
        content: params.question,
        ...(images.length > 0 && { imageCount: images.length })
      });

      let prompt: string;
      if (conversation.sessionId) {
        prompt = params.question;
      } else {
        const parts = [
          'Here is the board data:',
          '',
          params.boardContext || ''
        ];
        parts.push('', params.question);
        prompt = parts.join('\n');
      }

      const systemPrompt = [
        params.componentSchema,
        buildPrompt(prompts.boardAI)
      ]
        .filter(Boolean)
        .join('\n\n');

      const { proc, result } = await spawnAgent(provider, this.core.target(), {
        cwd: askCwd,
        prompt,
        allowedTools: 'Read,Grep,Glob,Agent',
        model: 'claude-opus-4-6',
        includePartialMessages: true,
        appendSystemPrompt: systemPrompt,
        images,
        resumeSessionId: conversation.sessionId || undefined,
        callbacks: {
          // Tagged, because several conversations stream down one channel.
          onLog: (entry) =>
            sendLog(
              Object.assign({}, entry, { conversationId: conversation.id })
            )
        }
      });

      this.askProcs.set(conversation.id, proc);
      const { text, sessionId } = await result;
      this.asks.addAnswer(conversation, text, sessionId);
      return text;
    } finally {
      this.askProcs.delete(conversation.id);
      this.asks.setBusy(conversation.id, false);
    }
  }

  /** Stop the CLI answering `conversationId` (Stop in the runner's
   *  Activity, which always names one), or every conversation's when none is
   *  named. */
  stopAsks(conversationId?: string): void {
    const ids = conversationId ? [conversationId] : [...this.askProcs.keys()];
    for (const id of ids) this.stopAsk(id);
  }

  /** Stop the CLI answering a conversation, if one is. */
  private stopAsk(conversationId: string): void {
    const proc = this.askProcs.get(conversationId);
    if (!proc) return;
    try {
      killTree(proc, 'SIGTERM');
    } catch {
      // already exited
    }
    this.askProcs.delete(conversationId);
  }

  /** Where the Ask agent sits: the primary clone for git spaces, else the
   *  workspace root. Shared by ask() and the terminal handoff so a resumed CLI
   *  lands in the exact cwd the thread was keyed to. */
  private boardCwd(): string {
    const config = this.core.readConfig();
    // Git repo when connected, else home.
    const paths = this.core.target().paths;
    return hasRepo(config) ? paths.repo : paths.root;
  }

  /** cwd for the board's Ask terminal, resolved by the board key. */
  boardTerminalTarget(): { cwd: string } {
    return { cwd: this.boardCwd() };
  }

  /**
   * Take the Ask conversation over in a terminal: ensure the space container,
   * stop the headless ask process (so the resumed CLI doesn't collide), and
   * return the resume id + provider. The sessionId is kept so the terminal
   * resumes the exact thread at the ask cwd.
   */
  async boardHandoff(conversationId?: string): Promise<{
    sessionId: string | null;
    provider: AgentProvider;
  }> {
    await this.core.ensureSpaceWorkspace();
    const conversation = await this.asks.find(conversationId);
    if (conversation) this.stopAsk(conversation.id);
    // One-way: the conversation moves to a terminal (resumed by id from the
    // on-disk session) and leaves Ask Board, so the same thread is never driven
    // from two places. Capture what the terminal needs, then drop it here.
    const handoff = {
      sessionId: conversation?.sessionId ?? null,
      provider: conversation?.provider ?? this.core.agentProvider()
    };
    if (conversation) await this.asks.remove(conversation.id);
    return handoff;
  }

  /** One Ask Board conversation for the client to hydrate on open. */
  async boardSession(
    conversationId?: string
  ): Promise<BoardAgentActionMap['boardSession']['result']> {
    const conversation = await this.asks.find(conversationId);
    if (!conversation) return { messages: [], conversationId, busy: false };
    return {
      messages: conversation.messages.slice(),
      conversationId: conversation.id,
      busy: this.asks.isBusy(conversation.id)
    };
  }

  boardSessions(): Promise<BoardConversationSummary[]> {
    return this.asks.list();
  }

  async boardSessionUpdate(
    payload: BoardAgentActionMap['boardSessionUpdate']['payload']
  ): Promise<void> {
    const { conversationId, ...patch } = payload;
    // Setting one aside mid-answer would leave a CLI nobody is reading.
    if (patch.archived) this.stopAsk(conversationId);
    await this.asks.update(conversationId, patch);
  }

  async boardSessionDelete(conversationId: string): Promise<void> {
    this.stopAsk(conversationId);
    await this.asks.remove(conversationId);
  }

  /** From a client older than conversations, whose "New conversation" used to
   *  wipe the one thread: set the current one aside instead. */
  async resetBoardSession(): Promise<void> {
    const conversation = await this.asks.find(undefined);
    if (!conversation) return;
    this.stopAsk(conversation.id);
    await this.asks.update(conversation.id, { archived: true });
  }

  destroy(): void {
    // The conversations stay in the store; only their CLIs die with us.
    for (const conversationId of [...this.askProcs.keys()]) {
      this.stopAsk(conversationId);
    }
  }
}
