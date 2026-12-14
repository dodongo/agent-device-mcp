export function truncate(text        , maxLength = 50)         {
  const trimmed = text.trim();
  const characters = Array.from(trimmed);
  if (characters.length <= maxLength) {
    return trimmed;
  }

  return `${characters.slice(0, maxLength).join("").trimEnd()}...`;
}
