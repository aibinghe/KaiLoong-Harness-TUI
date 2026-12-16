/** File-mutating tools whose execution creates, edits, or removes workspace files. */
export const MUTATING_FILE_TOOLS: ReadonlySet<string> = new Set([
  'write_file',
  'edit_file',
  'apply_patch',
])
