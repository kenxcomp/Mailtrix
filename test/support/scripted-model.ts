import type { TestContext } from 'node:test';
import { CHAT_QUESTIONS, type ChatQuestion } from '../../src/domain/contracts/chat-names.ts';
import type { ChatStep, InstructionEdit } from '../../src/domain/contracts/chat-schemas.ts';
import { MockHttpServer, type MockHttpReply } from './fakes.ts';

export type QuestionKind = ChatQuestion | 'triage' | 'draft' | 'other';
export interface AskedQuestion { kind: QuestionKind; system: string; user: string }
type Answer = object | string | 'hang' | 'drop' | ((question: AskedQuestion) => object | string | Promise<object | string>);

/** A model with the protocol `openai-compatible` that says what the test wrote down. An object becomes JSON, a string is the answer as it is. */
export class ScriptedModel {
  readonly server: MockHttpServer;
  /** Every question, in order. */
  readonly questions: AskedQuestion[] = [];
  /** The next answers for each kind. When there are none left, the standing answer is given. */
  readonly #next = new Map<QuestionKind, Answer[]>();
  readonly standing: Record<QuestionKind, Answer> = {
    step: { step: 'reply', text: 'Nothing to do.' } satisfies ChatStep, instructions: { result: 'none' } satisfies InstructionEdit, revise: { body: 'Revised text.' }, draft: { body: 'Written text.' },
    triage: { category: 'personal', severity: 'normal', summary: 'A summary by the model.', reason: 'A reason.' }, other: {},
  };
  private constructor(server: MockHttpServer) {
    this.server = server;
    server.reply = async ({ body }): Promise<MockHttpReply> => {
      const { messages } = JSON.parse(body) as { messages: { role: string; content: string }[] };
      const system = messages.find(({ role }) => role === 'system')?.content ?? '';
      const question: AskedQuestion = { kind: kindOf(system), system, user: messages.findLast(({ role }) => role === 'user')?.content ?? '' };
      this.questions.push(question);
      const scripted = this.#next.get(question.kind)?.shift() ?? this.standing[question.kind];
      const answer = typeof scripted === 'function' ? await scripted(question) : scripted;
      if (answer === 'hang' || answer === 'drop') return answer;
      return { body: JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: typeof answer === 'string' ? answer : JSON.stringify(answer) } }] }) };
    };
  }
  static async start(t: TestContext): Promise<ScriptedModel> {
    const server = await MockHttpServer.start();
    t.after(() => server.stop());
    return new ScriptedModel(server);
  }
  /** For `llm.add` with `runsLocally`. */
  get url(): string { return `${this.server.url}/v1`; }
  /** The next steps of the chat model, one for each question. */
  steps(...steps: (ChatStep | Answer)[]): void { this.answer('step', ...steps); }
  answer(kind: QuestionKind, ...answers: Answer[]): void { this.#next.set(kind, [...this.#next.get(kind) ?? [], ...answers]); }
  asked(kind: QuestionKind): AskedQuestion[] { return this.questions.filter((question) => question.kind === kind); }
}

function kindOf(system: string): QuestionKind {
  const first = system.split('\n', 1)[0]!;
  const chat = (Object.keys(CHAT_QUESTIONS) as ChatQuestion[]).find((kind) => first === CHAT_QUESTIONS[kind]);
  if (chat) return chat;
  if (first.startsWith('You write email for one user')) return 'draft';
  return first.startsWith('You sort incoming email') ? 'triage' : 'other';
}
