#!/usr/bin/env node
/**
 * Fails if any given file or directory holds something that looks like
 * personal data or a credential: an email outside the reserved example
 * domains, a bearer token, a Tally API key, a Kit webhook secret, or a signed
 * Tally URL with a real access token. Run over fixtures and captured test logs.
 *
 * Usage: node scripts/redact-check.mjs <path> [<path> ...]
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const RULES = [
  {
    name: "email",
    pattern: /[\w.+-]+@([\w-]+\.)+[a-z]{2,}/gi,
    allow: /@([\w-]+\.)*(example\.(com|org|net)|[\w-]+\.(test|invalid))$/i,
  },
  { name: "bearer token", pattern: /Bearer [A-Za-z0-9._~+/-]{20,}/g },
  { name: "Tally API key", pattern: /tly-[A-Za-z0-9]{8,}/g },
  { name: "Kit webhook secret", pattern: /whsec_[A-Za-z0-9]{8,}/g },
  {
    name: "signed URL token",
    pattern: /accessToken=(?!\[TOKEN\]|OTHER)[^&"\s]{8,}/g,
  },
];

function files(path) {
  if (statSync(path).isFile()) return [path];
  return readdirSync(path).flatMap((name) => files(join(path, name)));
}

const findings = [];
for (const file of process.argv.slice(2).flatMap(files)) {
  const text = readFileSync(file, "utf8");
  for (const rule of RULES) {
    for (const match of text.match(rule.pattern) ?? []) {
      if (!rule.allow?.test(match))
        findings.push(`${file}: ${rule.name}: ${match.slice(0, 12)}...`);
    }
  }
}

if (findings.length) {
  console.error(
    `redact-check: ${findings.length} finding(s)\n${findings.join("\n")}`,
  );
  process.exit(1);
}
console.log("redact-check: clean");
