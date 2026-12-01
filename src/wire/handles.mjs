// Model-facing text DSH writes in place of images and files (port of
// @deepseek-ai/dsh-llm src/content.ts, the variants without an execution-world path).

const quoted = (value) => JSON.stringify(value);

const imageIdentity = (ref) => (ref.name === undefined ? String(ref.attachmentId) : `${quoted(ref.name)} (${ref.attachmentId})`);

const digestOf = (ref) => String(ref.attachmentId).slice('sha256:'.length, 'sha256:'.length + 8);

/** Text-only routes: the image never leaves the harness. */
export function textOnlyImageText(ref) {
  return `[image omitted because this model accepts text only; attachment sha256:${digestOf(ref)}]`;
}

/** Handle in front of an image the route receives; `version` is the request image's dimensions. */
export function requestImageHandleText(ref, version) {
  const preview = `Image ${imageIdentity(ref)}; request preview ${version.width}x${version.height}px.`;
  return `${preview} It may be resized or re-encoded; source dimensions, format, and byte size may differ.`;
}

/** Placeholder for an occurrence a logged image-offload decision removed. */
export function offloadedImageText(ref) {
  return `[image omitted to fit request image limits; ${imageIdentity(ref)}. No local normalized image path is available; ask the user to attach it again if needed.]`;
}

/** Handle for a verbatim file; the model never receives file bytes, only this text. */
export function fileHandleText(ref) {
  return `[File ${quoted(ref.name)} (${ref.bytes} bytes, sha256:${digestOf(ref)}) was uploaded, but the current execution environment cannot access a readable path. Report that limitation if its contents are needed; do not claim to have read it.]`;
}
