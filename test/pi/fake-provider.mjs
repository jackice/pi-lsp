import { appendFileSync } from "node:fs";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";

export default function fakeProvider(pi) {
  const faux = fauxProvider({
    provider: "faux",
    api: "faux",
    models: [
      {
        id: "faux-1",
        name: "Faux 1",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 100_000,
        maxTokens: 4_096,
      },
    ],
  });
  let calls = 0;
  const record = (context) => {
    const tools = getCurrentTools(context.messages);
    const file = process.env.PI_LSP_CAPTURE;
    if (file !== undefined) {
      appendFileSync(
        file,
        `${JSON.stringify({
          call: calls,
          tools: tools.map((tool) => ({ name: tool.name, parameters: tool.parameters })),
          toolNames: tools.map((tool) => tool.name),
          messages: context.messages,
        })}\n`,
      );
    }
    calls += 1;
    const hold = process.env.PI_ACTIVATION_HOLD_MS;
    if (hold !== undefined && calls === 1) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(hold));
    }
    return tools;
  };
  faux.setResponses(
    Array.from({ length: 60 }, (_, index) => (context) => {
      const tools = record(context);
      if (index % 2 === 0 && tools.some((tool) => tool.name === "lsp")) {
        const action = process.env.PI_LSP_ACTION ?? "status";
        return fauxAssistantMessage(
          action === "definition"
            ? fauxToolCall("lsp", { action: "definition", file: "src/main.ts", line: 1, column: 7 })
            : fauxToolCall("lsp", { action: "status" }),
        );
      }
      return fauxAssistantMessage(tools.some((tool) => tool.name === "lsp") ? "done" : "no-lsp");
    }),
  );
  pi.registerProvider(faux.provider);
}
