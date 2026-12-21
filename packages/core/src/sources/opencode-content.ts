import { asJsonObject, asJsonString, type JsonObject, type JsonValue } from '../extract-util';

/** Map OpenCode message parts to content blocks: text→text, reasoning→thinking, tool→tool, patch→patch. */
export function buildContent(parts: JsonObject[]): JsonObject[] {
  const blocks: JsonObject[] = [];
  for (const p of parts) {
    switch (p.type) {
      case 'text': {
        const text = asJsonString(p.text);
        if (text?.trim()) blocks.push({ type: 'text', text });
        break;
      }
      case 'reasoning': {
        const text = asJsonString(p.text);
        if (text?.trim()) blocks.push({ type: 'thinking', thinking: text });
        break;
      }
      case 'tool': {
        // Faithful to the source `state` (input/output/status/error) so the extractors read one shape.
        // Keys stay ABSENT when the source lacks them (undefined would vanish in JSON,
        // null would not - and the transcript byte-compares matter).
        const block: JsonObject = { type: 'tool' };
        if (p.tool !== undefined) block.tool = p.tool;
        if (p.state !== undefined) block.state = p.state;
        blocks.push(block);
        break;
      }
      case 'patch':
        if (Array.isArray(p.files)) blocks.push({ type: 'patch', files: p.files });
        break;
    }
  }
  return blocks;
}

/**
 * Map OpenCode 2 assistant content to the same blocks. Version 2 names the tool in
 * `name`, returns output as `state.content` items and errors as objects; the
 * extractors read the legacy `tool`, `state.output` and string `state.error`.
 */
export function buildV2Content(content: JsonObject[]): JsonObject[] {
  return buildContent(
    content.map((p) => {
      if (p.type !== 'tool') return p;
      const block: JsonObject = { type: 'tool' };
      if (p.name !== undefined) block.tool = p.name;
      const state = asJsonObject(p.state);
      if (state) block.state = legacyToolState(state);
      return block;
    }),
  );
}

function legacyToolState(state: JsonObject): JsonObject {
  const legacy: JsonObject = {};
  if (state.status !== undefined) legacy.status = state.status;
  if (state.input !== undefined) legacy.input = state.input;
  const output = toolText(state.content);
  if (output) legacy.output = output;
  const error = asJsonString(asJsonObject(state.error)?.message);
  if (error !== undefined) legacy.error = error;
  return legacy;
}

/** Text items of a tool result; file items are references, not searchable text. */
function toolText(content: JsonValue | undefined): string {
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((item) => {
      const value = asJsonObject(item);
      return value?.type === 'text' ? (asJsonString(value.text) ?? []) : [];
    })
    .join('\n');
}

/** Epoch-ms → ISO-8601, or '' for a missing/invalid time (parser skips '' timestamps). */
export function isoTime(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return '';
  return new Date(ms).toISOString();
}
