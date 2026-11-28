// Prints the SHA-256 hex hash of a partner key, for use as a key in the PARTNERS JSON.
const key = process.argv[2];
if (!key) {
  console.error("Usage: npm run hash-key -- <partner key>");
  process.exit(1);
}
const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
console.log(Buffer.from(digest).toString("hex"));
