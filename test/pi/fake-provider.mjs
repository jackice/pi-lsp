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
  faux.setResponses([
    (context) => {
      const tools = getCurrentTools(context.messages);
      const capture = process.env.PI_LSP_CAPTURE;
      if (capture !== undefined) {
        appendFileSync(
          capture,
          `${JSON.stringify({
            call: calls,
            tools: tools.map((tool) => ({ name: tool.name, parameters: tool.parameters })),
            toolNames: tools.map((tool) => tool.name),
            messages: context.messages,
          })}\n`,
        );
      }
      calls += 1;
      if (calls === 1 && tools.some((tool) => tool.name === "lsp")) {
        return fauxAssistantMessage(fauxToolCall("lsp", { action: "status" }));
      }
      return fauxAssistantMessage(tools.some((tool) => tool.name === "lsp") ? "done" : "no-lsp");
    },
    () => fauxAssistantMessage("done"),
  ]);
  pi.registerProvider(faux.provider);
}
