'use strict';

/**
 * Pure-JS ISO/IEC 18004 QR Code SVG generator (Error Correction Level M, Byte mode, Versions 1–6).
 * Zero external dependencies. Supports payloads up to 106 UTF-8 bytes.
 */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j += 1) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return Array.from(rem);
}

// EC Level M specifications for versions 1 through 6
const VERSION_SPECS = [
  null,
  { version: 1, size: 21, totalData: 16, ecPerBlock: 10, blocks: [16], align: [] },
  { version: 2, size: 25, totalData: 28, ecPerBlock: 16, blocks: [28], align: [6, 18] },
  { version: 3, size: 29, totalData: 44, ecPerBlock: 26, blocks: [44], align: [6, 22] },
  { version: 4, size: 33, totalData: 64, ecPerBlock: 18, blocks: [32, 32], align: [6, 26] },
  { version: 5, size: 37, totalData: 86, ecPerBlock: 24, blocks: [43, 43], align: [6, 30] },
  { version: 6, size: 41, totalData: 108, ecPerBlock: 16, blocks: [27, 27, 27, 27], align: [6, 34] },
];

function selectVersion(byteLen) {
  for (let v = 1; v < VERSION_SPECS.length; v += 1) {
    // Byte mode header: 4 bits mode + 8 bits length = 12 bits (2 bytes capacity overhead)
    const maxBytes = VERSION_SPECS[v].totalData - 2;
    if (byteLen <= maxBytes) return VERSION_SPECS[v];
  }
  throw new Error(`QR payload too long (${byteLen} bytes; max 106 bytes)`);
}

function encodeDataCodewords(bytes, spec) {
  const bits = [];
  const pushBits = (val, count) => {
    for (let i = count - 1; i >= 0; i -= 1) {
      bits.push((val >> i) & 1);
    }
  };

  // Byte mode indicator: 0100
  pushBits(0b0100, 4);
  // Character count indicator (8 bits for versions 1–9)
  pushBits(bytes.length, 8);
  for (let i = 0; i < bytes.length; i += 1) {
    pushBits(bytes[i], 8);
  }

  const maxBits = spec.totalData * 8;
  const termLen = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < termLen; i += 1) bits.push(0);

  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let cw = 0;
    for (let b = 0; b < 8; b += 1) cw = (cw << 1) | bits[i + b];
    codewords.push(cw);
  }

  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (codewords.length < spec.totalData) {
    codewords.push(padBytes[padIdx % 2]);
    padIdx += 1;
  }

  // Split into RS blocks & interleave
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (const blockLen of spec.blocks) {
    const slice = codewords.slice(offset, offset + blockLen);
    offset += blockLen;
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeEcc(slice, spec.ecPerBlock));
  }

  const interleaved = [];
  const maxDataLen = Math.max(...spec.blocks);
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const blk of dataBlocks) {
      if (i < blk.length) interleaved.push(blk[i]);
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const blk of ecBlocks) {
      interleaved.push(blk[i]);
    }
  }

  return interleaved;
}

function computeFormatBits(maskIndex) {
  // EC Level M indicator = 00
  const data = (0b00 << 3) | maskIndex;
  let rem = data << 10;
  const poly = 0x537;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >> i) & 1) {
      rem ^= poly << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function createMatrix(size) {
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));
  return { modules, reserved, size };
}

function setModule(mat, r, c, dark, isReserved = true) {
  if (r < 0 || c < 0 || r >= mat.size || c >= mat.size) return;
  mat.modules[r][c] = dark ? 1 : 0;
  if (isReserved) mat.reserved[r][c] = 1;
}

function drawFinder(mat, top, left) {
  for (let dr = -1; dr <= 7; dr += 1) {
    for (let dc = -1; dc <= 7; dc += 1) {
      const r = top + dr;
      const c = left + dc;
      if (r < 0 || c < 0 || r >= mat.size || c >= mat.size) continue;
      const inOuter = dr === 0 || dr === 6 || dc === 0 || dc === 6;
      const inInner = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
      const inBounds = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      setModule(mat, r, c, inBounds && (inOuter || inInner), true);
    }
  }
}

function drawAlignment(mat, centerR, centerC) {
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      const dist = Math.max(Math.abs(dr), Math.abs(dc));
      setModule(mat, centerR + dr, centerC + dc, dist === 0 || dist === 2, true);
    }
  }
}

function setupFunctionPatterns(mat, spec) {
  const s = mat.size;
  drawFinder(mat, 0, 0);
  drawFinder(mat, 0, s - 7);
  drawFinder(mat, s - 7, 0);

  // Timing patterns
  for (let i = 8; i < s - 8; i += 1) {
    const dark = i % 2 === 0;
    setModule(mat, 6, i, dark, true);
    setModule(mat, i, 6, dark, true);
  }

  // Alignment patterns (skip corners overlapping finder patterns)
  for (const ar of spec.align) {
    for (const ac of spec.align) {
      if ((ar === 6 && ac === 6) || (ar === 6 && ac === s - 7) || (ar === s - 7 && ac === 6)) {
        continue;
      }
      drawAlignment(mat, ar, ac);
    }
  }

  // Reserve format info strips
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      setModule(mat, 8, i, false, true);
      setModule(mat, i, 8, false, true);
    }
  }
  for (let i = 0; i < 8; i += 1) {
    setModule(mat, 8, s - 1 - i, false, true);
  }
  for (let i = 0; i < 7; i += 1) {
    setModule(mat, s - 1 - i, 8, false, true);
  }
  // Dark module
  setModule(mat, 4 * spec.version + 9, 8, true, true);
}

function placeDataBits(mat, codewords) {
  const s = mat.size;
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let rightCol = s - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) rightCol -= 1; // Skip vertical timing pattern
    for (let step = 0; step < s; step += 1) {
      const r = upward ? s - 1 - step : step;
      for (let dc = 0; dc < 2; dc += 1) {
        const c = rightCol - dc;
        if (mat.reserved[r][c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          const byte = codewords[bitIdx >> 3];
          bit = (byte >> (7 - (bitIdx & 7))) & 1;
          bitIdx += 1;
        }
        mat.modules[r][c] = bit;
      }
    }
    upward = !upward;
  }
}

function maskCondition(maskIndex, r, c) {
  switch (maskIndex) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function writeFormatInfo(mat, maskIndex) {
  const s = mat.size;
  const bits = computeFormatBits(maskIndex);

  // Copy 1: around top-left finder pattern (bit 14 MSB at (8,0) .. bit 0 LSB at (0,8))
  for (let i = 0; i <= 5; i += 1) setModule(mat, 8, i, (bits >> (14 - i)) & 1, true);
  setModule(mat, 8, 7, (bits >> 8) & 1, true);
  setModule(mat, 8, 8, (bits >> 7) & 1, true);
  setModule(mat, 7, 8, (bits >> 6) & 1, true);
  for (let i = 9; i < 15; i += 1) setModule(mat, 14 - i, 8, (bits >> (14 - i)) & 1, true);

  // Copy 2: bottom-left vertical (bits 14..8) & top-right horizontal (bits 7..0)
  for (let i = 0; i < 7; i += 1) setModule(mat, s - 1 - i, 8, (bits >> (14 - i)) & 1, true);
  for (let i = 0; i < 8; i += 1) setModule(mat, 8, s - 8 + i, (bits >> (7 - i)) & 1, true);

  // Ensure the fixed dark module at (4 * version + 9, 8) stays dark
  setModule(mat, s - 8, 8, true, true);
}

function computePenalty(mat) {
  const s = mat.size;
  const m = mat.modules;
  let penalty = 0;

  // Rule 1: runs of 5+ same color in rows and columns
  for (let r = 0; r < s; r += 1) {
    let run = 1;
    for (let c = 1; c < s; c += 1) {
      if (m[r][c] === m[r][c - 1]) {
        run += 1;
      } else {
        if (run >= 5) penalty += 3 + (run - 5);
        run = 1;
      }
    }
    if (run >= 5) penalty += 3 + (run - 5);
  }
  for (let c = 0; c < s; c += 1) {
    let run = 1;
    for (let r = 1; r < s; r += 1) {
      if (m[r][c] === m[r - 1][c]) {
        run += 1;
      } else {
        if (run >= 5) penalty += 3 + (run - 5);
        run = 1;
      }
    }
    if (run >= 5) penalty += 3 + (run - 5);
  }

  // Rule 2: 2x2 blocks
  for (let r = 0; r < s - 1; r += 1) {
    for (let c = 0; c < s - 1; c += 1) {
      const v = m[r][c];
      if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) {
        penalty += 3;
      }
    }
  }

  // Rule 4: dark/light balance
  let dark = 0;
  for (let r = 0; r < s; r += 1) {
    for (let c = 0; c < s; c += 1) dark += m[r][c];
  }
  const pct = (dark * 100) / (s * s);
  penalty += Math.floor(Math.abs(pct - 50) / 5) * 10;

  return penalty;
}

function generateQrMatrix(text) {
  const bytes = Buffer.from(String(text), 'utf8');
  const spec = selectVersion(bytes.length);
  const codewords = encodeDataCodewords(bytes, spec);

  const base = createMatrix(spec.size);
  setupFunctionPatterns(base, spec);
  placeDataBits(base, codewords);

  let bestPenalty = Infinity;
  let bestMatrix = null;

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = {
      size: base.size,
      reserved: base.reserved,
      modules: base.modules.map((row) => new Uint8Array(row)),
    };
    for (let r = 0; r < candidate.size; r += 1) {
      for (let c = 0; c < candidate.size; c += 1) {
        if (!candidate.reserved[r][c] && maskCondition(mask, r, c)) {
          candidate.modules[r][c] ^= 1;
        }
      }
    }
    writeFormatInfo(candidate, mask);
    const score = computePenalty(candidate);
    if (score < bestPenalty) {
      bestPenalty = score;
      bestMatrix = candidate;
    }
  }

  return {
    version: spec.version,
    size: bestMatrix.size,
    modules: bestMatrix.modules,
  };
}

function generateQrSvg(text, options = {}) {
  const quietZone = options.quietZone ?? 4;
  const fg = options.fg || '#0f172a';
  const bg = options.bg || '#ffffff';
  const sizePx = options.sizePx || 200;

  const qr = generateQrMatrix(text);
  const dim = qr.size + quietZone * 2;
  const paths = [];
  for (let r = 0; r < qr.size; r += 1) {
    for (let c = 0; c < qr.size; c += 1) {
      if (qr.modules[r][c]) {
        paths.push(`M${c + quietZone},${r + quietZone}h1v1h-1z`);
      }
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${sizePx}" height="${sizePx}" role="img" aria-label="Digital bus pass QR code" shape-rendering="crispEdges"><rect width="${dim}" height="${dim}" fill="${bg}"/><path d="${paths.join('')}" fill="${fg}"/></svg>`;
}

module.exports = {
  generateQrMatrix,
  generateQrSvg,
  rsComputeEcc,
};
