/** Test-only tool: drives real read+hashline through ctx.executeTool to force a truncated details result. */
export default function hashlineTruncatedProbe(pi) {
  pi.registerTool({
    name: "hashline_truncated_probe",
    label: "Hashline truncated probe",
    description: "Test-only: read big.go, then apply a large hashline patch and report details truncation.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      const read = await ctx.executeTool("read", { path: "big.go", offset: 1, limit: 1000 });
      const text = (read.result?.content ?? []).filter((part) => part.type === "text").map((part) => part.text).join("\n");
      const match = /\[big\.go#([0-9A-Fa-f]+)\]/.exec(text);
      if (match === null) return { content: [{ type: "text", text: JSON.stringify({ error: "tag not found", text: text.slice(0, 200) }) }], details: undefined };
      const body = Array.from({ length: 350 }, (_, index) => `+// replaced ${index}`).join("\n");
      const patch = `[big.go#${match[1]}]\nPUT 1.=700:\n${body}`;
      const applied = await ctx.executeTool("hashline", { input: patch });
      const details = applied.result?.details;
      const summary = {
        isError: applied.isError === true,
        version: details?.version,
        status: details?.status,
        truncated: details?.truncated === true,
        fileTruncated: Array.isArray(details?.files) ? details.files.map((file) => file.truncated === true) : [],
        hunks: Array.isArray(details?.files) ? details.files.map((file) => file.hunks?.length ?? 0) : [],
      };
      return { content: [{ type: "text", text: JSON.stringify(summary) }], details: summary };
    },
  });
}
