import { streamResponse } from "@lovable.dev/ai-gateway";

export type FixFile = { path: string; content: string };
export type BuildError = { file: string; line: number; message: string };

export async function aiFix(args: {
  src: string;
  tgt: string;
  errors: BuildError[];
  files: FixFile[];
}): Promise<{ files: FixFile[]; notes: string }> {
  const errorText = args.errors.map((e) => `${e.file}:${e.line}: ${e.message}`).join("\n");
  const filesText = args.files.map((f) => `=== FILE ${f.path} ===\n${f.content}`).join("\n\n");
  const stream = await streamResponse({
    model: "openai/gpt-6.1-terra",
    instructions:
      `You port Minecraft Fabric mods from Minecraft ${args.src} to Minecraft ${args.tgt}. ` +
      "The code is decompiled and uses official Mojang mappings. Fix the compile errors by updating the code to the APIs of the target Minecraft and Fabric API versions " +
      "(renamed classes, moved packages, changed method signatures, registry and component changes, mixin targets). " +
      "Keep the mod's behaviour. Return the complete new content of every file you change, using the exact same paths. Never return unchanged files.",
    input: `Compile errors:\n${errorText}\n\nFiles:\n${filesText}`,
    text: {
      format: {
        type: "json_schema",
        name: "fixes",
        strict: true,
        schema: {
          type: "object",
          additionalProperties: false,
          required: ["files", "notes"],
          properties: {
            notes: { type: "string" },
            files: {
              type: "array",
              items: {
                type: "object",
                additionalProperties: false,
                required: ["path", "content"],
                properties: { path: { type: "string" }, content: { type: "string" } },
              },
            },
          },
        },
      },
    },
  });
  let out = "";
  for await (const ev of stream) {
    if (ev.type === "response.output_text.delta") out += ev.delta;
  }
  const parsed = JSON.parse(out) as { files: FixFile[]; notes: string };
  const allowed = new Set(args.files.map((f) => f.path));
  return { notes: parsed.notes, files: parsed.files.filter((f) => allowed.has(f.path)) };
}
