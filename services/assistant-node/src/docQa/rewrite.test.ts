import { AIMessage, HumanMessage, SystemMessage, type BaseMessage } from "@langchain/core/messages";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { ChatResult } from "@langchain/core/outputs";
import { describe, expect, it } from "vitest";
import { buildRewriteMessage, cleanRewrite, createRewrite, isFollowUp, REWRITE_PROMPT } from "./rewrite.js";

describe("isFollowUp", () => {
  it.each([
    "And which form do I use?",
    "and what should I do about it?",
    "What about the deposit?",
    "How about parking?",
    "Who approves amounts above that?",
    "What is the torque for that one?",
    "How many days do I have to claim that?",
    "Also, is it refundable?",
  ])("catches %j", (question) => expect(isFollowUp(question)).toBe(true));

  it.each([
    "What is the monthly rent?",
    "Which form is used for claims under clause 11.3?",
    "Is there a dental benefit?",
    "What does error code E-117 mean?",
    "",
  ])("leaves %j alone", (question) => expect(isFollowUp(question)).toBe(false));

  it("does not treat a long question as a follow-up just because it says 'that'", () => {
    expect(isFollowUp("What happens to the rent for the whole month-to-month period after the lease term ends, and does that change in winter?")).toBe(false);
  });
});

describe("buildRewriteMessage", () => {
  it("lists the earlier questions and answers, oldest first, and the follow-up last, with long answers cut", () => {
    const message = buildRewriteMessage(
      [
        { question: "What is the lodging limit?", answer: "205 dollars\nper day (p. 6)." },
        { question: "Who approves more?", answer: "x".repeat(500) },
      ],
      "And the form?",
    );
    expect(message.startsWith("Earlier:\n\nQ: What is the lodging limit?\nA: 205 dollars per day (p. 6).\n\nQ: Who approves more?\nA: xxx")).toBe(true);
    expect(message.endsWith("\n\nFollow-up question: And the form?")).toBe(true);
    expect(message).not.toContain("x".repeat(301));
  });
});

describe("cleanRewrite", () => {
  const original = "And the form?";

  it("takes the first line, without quotes or a label", () => {
    expect(cleanRewrite("Which form is used for lodging claims?", original)).toBe("Which form is used for lodging claims?");
    expect(cleanRewrite('"Which form is used for lodging claims?"\nThis is because...', original)).toBe("Which form is used for lodging claims?");
    expect(cleanRewrite("Rewritten question: Which form is used?", original)).toBe("Which form is used?");
    expect(cleanRewrite("  “Which form?”  ", original)).toBe("Which form?");
  });

  it("gives back the original when the reply is empty or too long", () => {
    expect(cleanRewrite("", original)).toBe(original);
    expect(cleanRewrite("   \n  ", original)).toBe(original);
    expect(cleanRewrite("x".repeat(301), original)).toBe(original);
    expect(cleanRewrite("x".repeat(40), original, 20)).toBe(original);
  });
});

class FakeModel extends BaseChatModel {
  seen: BaseMessage[][] = [];
  constructor(private readonly reply: string | Error) {
    super({});
  }
  _llmType() {
    return "fake";
  }
  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    this.seen.push(messages);
    if (this.reply instanceof Error) throw this.reply;
    return { generations: [{ message: new AIMessage(this.reply), text: this.reply }] };
  }
}

describe("createRewrite", () => {
  const history = [{ question: "What is the lodging limit?", answer: "205 dollars per day (p. 6)." }];

  it("sends the instructions and the conversation, and returns the cleaned question", async () => {
    const model = new FakeModel('"Which form is used for lodging claims?"');
    const rewrite = createRewrite(model, { timeoutSeconds: 5 });
    expect(await rewrite(history, "And the form?")).toBe("Which form is used for lodging claims?");

    const [system, user] = model.seen[0]!;
    expect(system).toBeInstanceOf(SystemMessage);
    expect(system!.content).toBe(REWRITE_PROMPT);
    expect(user).toBeInstanceOf(HumanMessage);
    expect(String(user!.content)).toContain("Follow-up question: And the form?");
    expect(String(user!.content)).toContain("Q: What is the lodging limit?");
  });

  it("gives back the question when the model's reply is unusable", async () => {
    expect(await createRewrite(new FakeModel("   "), { timeoutSeconds: 5 })(history, "And the form?")).toBe("And the form?");
  });

  it("lets an error through, so the caller can fall back", async () => {
    await expect(createRewrite(new FakeModel(new Error("model down")), { timeoutSeconds: 5 })(history, "And the form?")).rejects.toThrow("model down");
  });
});
