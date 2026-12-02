/** Safe transfer diagnostics; messages never retain a signed URL or upstream body. */
export function workspaceTransferError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}
