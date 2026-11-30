import { writeFileSync } from "node:fs";
export default function payloadProbe(pi) {
  pi.on("before_provider_request", (event) => {
    const file = process.env.PAYLOAD_FILE;
    if (file === undefined) return;
    const payload = event.payload;
    const direct = Array.isArray(payload?.tools) ? payload.tools : [];
    const additional = Array.isArray(payload?.input)
      ? payload.input.flatMap((item) => (item?.type === "additional_tools" && Array.isArray(item.tools) ? item.tools : []))
      : [];
    const tools = [...direct, ...additional];
    writeFileSync(
      file,
      JSON.stringify(
        {
          model: payload?.model,
          toolNames: tools.map((tool) => tool?.name ?? tool?.function?.name ?? null),
          tools: tools.map((tool) => ({
            name: tool?.name ?? tool?.function?.name,
            bytes: Buffer.byteLength(JSON.stringify(tool)),
          })),
        },
        null,
        2,
      ),
    );
  });
}
