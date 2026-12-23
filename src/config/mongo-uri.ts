const MONGO_URI_DATABASE_PATTERN =
  /^mongodb(?:\+srv)?:\/\/[^/?#]+\/([A-Za-z0-9_-]{1,63})(?:\?[^#]*)?$/;

export function getMongoDatabaseNameFromUri(uri: string): string | undefined {
  const normalized = uri.trim();
  if (normalized === "" || /\s/.test(normalized)) return undefined;
  return MONGO_URI_DATABASE_PATTERN.exec(normalized)?.[1];
}
