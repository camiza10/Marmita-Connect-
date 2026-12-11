// Usado antes de npm ci. A versão vem de node -v nos dois scripts de entrada.
const version = process.argv[2] || "";
const match = /^v(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?(?:\+[\w.-]+)?$/.exec(version);
if (match) {
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const prerelease = match[4];
  const aboveMinimum = major > 22 || (major === 22 && minor > 12);
  const atMinimumMinor = major === 22 && minor === 12;
  if (aboveMinimum || (atMinimumMinor && (patch > 0 || !prerelease))) {
    console.log(`[OK] Node.js ${version} atende ao requisito >= 22.12.0.`);
    process.exit(0);
  }
}
console.error(`[BLOQUEIO AMBIENTAL] Node.js ${version} detectado. Exigido Node.js >= 22.12.0.`);
process.exit(1);
