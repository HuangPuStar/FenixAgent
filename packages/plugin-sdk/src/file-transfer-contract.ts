/** Files at this boundary use the existing multipart and file-ws transport. */
export const FILE_TRANSFER_THRESHOLD_BYTES = 20 * 1024 * 1024;
/** Shared workspace transfer budget; preview and editor limits remain independent. */
export const FILE_TRANSFER_MAX_BYTES = 1024 * 1024 * 1024;
/** Bound each HTTP data transfer and the corresponding machine operation. */
export const FILE_TRANSFER_TIMEOUT_MS = 10 * 60_000;
/** Leave the transport time to report a bounded operation's final error. */
export const FILE_TRANSFER_CLIENT_TIMEOUT_MS = 11 * 60_000;
/** Presigned links must remain valid throughout one bounded transfer. */
export const FILE_TRANSFER_URL_TTL_SECONDS = 15 * 60;
