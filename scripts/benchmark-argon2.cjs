"use strict";

const { hash, verify, Algorithm } = require("@node-rs/argon2");

// OWASP Password Storage Cheat Sheet recommended minimum for Argon2id:
// 19 MiB RAM (19456 KiB), 2 iterations, parallelism 1, 32-byte tag
const OWASP_PARAMS = {
  algorithm: Algorithm.Argon2id,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
  outputLen: 32,
};

async function main() {
  const password = "Benchmark#PulseShelf2026!";
  // Warmup
  const h0 = await hash(password, OWASP_PARAMS);
  await verify(h0, password);

  const hashMs = [];
  const verifyMs = [];
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    const h = await hash(password, OWASP_PARAMS);
    const t1 = performance.now();
    const ok = await verify(h, password);
    const t2 = performance.now();
    if (!ok) throw new Error("Argon2id verification failed during benchmark.");
    hashMs.push(Number((t1 - t0).toFixed(2)));
    verifyMs.push(Number((t2 - t1).toFixed(2)));
  }

  const avg = (arr) => Number((arr.reduce((s, n) => s + n, 0) / arr.length).toFixed(2));
  console.log(
    JSON.stringify(
      {
        package: "@node-rs/argon2@2.2.2",
        algorithm: "Argon2id (RFC 9106 / OWASP min: m=19456 KiB, t=2, p=1, outputLen=32)",
        platform: `${process.platform}/${process.arch} Node ${process.version}`,
        hashIterationsMs: hashMs,
        verifyIterationsMs: verifyMs,
        avgHashMs: avg(hashMs),
        avgVerifyMs: avg(verifyMs),
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
