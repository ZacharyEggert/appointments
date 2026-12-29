export function escapeHtml(value: string) {
  // Braces too: Shopify evaluates Liquid in app proxy HTML after it leaves the app.
  return value.replace(
    /[&<>"'{}]/g,
    (character) => `&#${character.charCodeAt(0)};`,
  );
}
